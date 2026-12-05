const crypto = require("node:crypto");

const USER_AGENT = "QuyangNotes-Windows/0.11.41";
const SYNC_INTERVAL_MILLIS = 10 * 60_000;
const REQUEST_SPACING_MILLIS = 250;
const TRAFFIC_QUOTA_COOLDOWN_MILLIS = 6 * 60 * 60_000;
const MAX_REMOTE_DIRECTORIES = 100;
const MAX_REMOTE_FILES = 5_000;

function authHeader(config) {
  const pair = `${config.username || ""}:${config.password || ""}`;
  return `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
}

function normalizeConfig(config) {
  if (!config?.fileUrl?.trim()) throw new Error("请先填写 WebDAV 地址");
  const url = new URL(config.fileUrl.trim());
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("WebDAV 地址必须以 http:// 或 https:// 开头");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "/dav") {
    url.pathname = "/dav/曲阳便签/";
  }
  return {
    rootUrl: url,
    username: config.username || "",
    password: config.password || ""
  };
}

async function request(config, targetUrl, options = {}) {
  return fetch(targetUrl, {
    ...options,
    headers: {
      Authorization: authHeader(config),
      "User-Agent": USER_AGENT,
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(30_000)
  });
}

async function ensureText(response, action) {
  if (!response.ok && response.status !== 207) {
    const details = (await response.text().catch(() => "")).slice(0, 300);
    const trafficRateExhausted = response.status === 403 &&
      /TrafficRateExhausted|downstream traffic rate is exhausted/i.test(details);
    const rateLimited = [429, 503].includes(response.status) || trafficRateExhausted;
    const retryAfterHeader = response.headers.get("retry-after");
    const retryAfterSeconds = Number(retryAfterHeader);
    const retryAfterDate = Date.parse(retryAfterHeader || "");
    const defaultCooldown = trafficRateExhausted
      ? TRAFFIC_QUOTA_COOLDOWN_MILLIS
      : response.status === 503
        ? 10 * 60_000
        : 5 * 60_000;
    const retryAfterMs = trafficRateExhausted
      ? TRAFFIC_QUOTA_COOLDOWN_MILLIS
      : Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? retryAfterSeconds * 1000
      : Number.isFinite(retryAfterDate)
        ? Math.max(0, retryAfterDate - Date.now())
        : rateLimited
          ? defaultCooldown
          : 0;
    const error = new Error(
      trafficRateExhausted
        ? `${action}失败：坚果云下载流量额度已耗尽（HTTP 403 · TrafficRateExhausted），请等待额度重置或升级账户`
        : `${action}失败：HTTP ${response.status}${details ? ` · ${details}` : ""}`
    );
    error.status = response.status;
    error.retryAfterMs = retryAfterMs;
    error.rateLimited = rateLimited;
    error.trafficRateExhausted = trafficRateExhausted;
    throw error;
  }
  return response;
}

function waitForRequestSpacing() {
  return new Promise((resolve) => setTimeout(resolve, REQUEST_SPACING_MILLIS));
}

async function ensureDirectory(config) {
  const response = await request(config, config.rootUrl, {
    method: "MKCOL"
  });
  if ([201, 204, 301, 302, 405, 409].includes(response.status)) return;
  await ensureText(response, "创建 WebDAV 目录");
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function unescapeXml(value) {
  return String(value)
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'");
}

function buildFrontmatter(note) {
  const markdown = note.bodyMarkdown || note.bodyText || "";
  const encodedMarkdown = Buffer.from(markdown, "utf8").toString("base64");
  return [
    "---",
    `id: ${note.id}`,
    `title: ${JSON.stringify(note.title || "")}`,
    `createdAt: ${Number(note.createdAt) || Date.now()}`,
    `updatedAt: ${Number(note.updatedAt) || Date.now()}`,
    `starred: ${Boolean(note.starred)}`,
    `pinned: ${Boolean(note.pinned)}`,
    `trashed: ${Boolean(note.trashed)}`,
    `folderId: ${note.folderId ? JSON.stringify(note.folderId) : "null"}`,
    `bodyMarkdownBase64: ${encodedMarkdown}`,
    "---",
    "",
    markdown
  ].join("\n");
}

function unquote(value) {
  if (value === "null" || value == null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return String(value).replace(/^["']|["']$/g, "");
  }
}

function decodeBase64Url(value) {
  try {
    return Buffer.from(String(value || ""), "base64url").toString("utf8");
  } catch {
    return "";
  }
}

function metadataLines(source) {
  return new Map(
    String(source || "")
      .split(/\r?\n/)
      .map((line) => {
        const separator = line.indexOf("=");
        if (separator <= 0) return null;
        return [line.slice(0, separator), line.slice(separator + 1)];
      })
      .filter(Boolean)
  );
}

function frontmatterValues(source) {
  return new Map(
    String(source || "")
      .split(/\r?\n/)
      .map((line) => {
        const separator = line.indexOf(": ");
        if (separator <= 0) return null;
        return [line.slice(0, separator), line.slice(separator + 2)];
      })
      .filter(Boolean)
  );
}

function stableNoteIdForFileName(fileName) {
  let hash = 0;
  const value = String(fileName || "markdown").toLowerCase();
  for (let index = 0; index < value.length; index++) {
    hash = (Math.imul(hash, 31) + value.charCodeAt(index)) | 0;
  }
  const externalIdBase = 1n << 62n;
  return (externalIdBase | BigInt.asUintN(62, BigInt(hash))).toString();
}

function normalizedNoteId(value, fileName) {
  const id = String(value || "").trim();
  return /^\d+$/.test(id) ? id : stableNoteIdForFileName(fileName);
}

function noteContentHash(note) {
  const content = JSON.stringify({
    title: String(note?.title || ""),
    bodyMarkdown: String(note?.bodyMarkdown || ""),
    createdAt: Number(note?.createdAt) || 0,
    updatedAt: Number(note?.updatedAt) || 0,
    starred: Boolean(note?.starred),
    pinned: Boolean(note?.pinned),
    trashed: Boolean(note?.trashed),
    folderId: note?.folderId == null ? null : String(note.folderId),
    tags: String(note?.tags || "")
  });
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function noteSyncContentHash(note) {
  const title = String(note?.title || "").trim().toLocaleLowerCase();
  const body = String(note?.bodyMarkdown || "").replaceAll("\r\n", "\n");
  if (!title && !body.trim()) return "";
  return crypto.createHash("sha256")
    .update(title, "utf8")
    .update("\u0000", "utf8")
    .update(body, "utf8")
    .digest("hex");
}

function deduplicateNotesByKey(notes, keyFor) {
  const result = [];
  const noteIndexes = new Map();
  for (const note of notes || []) {
    const key = keyFor(note);
    if (!key) {
      result.push(note);
      continue;
    }
    const existingIndex = noteIndexes.get(key);
    if (existingIndex == null) {
      noteIndexes.set(key, result.length);
      result.push(note);
      continue;
    }
    const existing = result[existingIndex];
    const existingUpdatedAt = Number(existing?.updatedAt) || 0;
    const noteUpdatedAt = Number(note?.updatedAt) || 0;
    const existingBodyLength = String(existing?.bodyMarkdown || "").length;
    const noteBodyLength = String(note?.bodyMarkdown || "").length;
    if (
      noteUpdatedAt > existingUpdatedAt ||
      (
        noteUpdatedAt === existingUpdatedAt &&
        noteBodyLength > existingBodyLength
      ) ||
      (
        noteUpdatedAt === existingUpdatedAt &&
        noteBodyLength === existingBodyLength &&
        Boolean(existing?.trashed) &&
        !Boolean(note?.trashed)
      )
    ) {
      result[existingIndex] = note;
    }
  }
  return result;
}

function deduplicateLocalNotes(notes) {
  const uniqueFiles = deduplicateNotesByKey(
    notes,
    (note) => {
      const remoteFileName = String(note?.remoteFileName || "");
      return remoteFileName ? `remote:${remoteFileName}` : "";
    }
  );
  return deduplicateNotesByKey(
    uniqueFiles,
    (note) => noteSyncContentHash(note)
  );
}

function repairOversizedImageCaptions(markdown) {
  return String(markdown || "").replace(/!\[([^\]]*)\]\(/g, (match, caption) =>
    caption.length > 512 ? "![图片](" : match
  );
}

function repairOversizedImageCaptionsInNotes(notes) {
  let repaired = 0;
  for (const note of notes || []) {
    const original = String(note?.bodyMarkdown || "");
    const cleaned = repairOversizedImageCaptions(original);
    if (cleaned !== original) {
      note.bodyMarkdown = cleaned;
      repaired++;
    }
  }
  return repaired;
}

function fileNameTitle(fileName) {
  const name = String(fileName || "").split("/").pop() || "";
  return name.replace(/\.(?:md|markdown|txt)$/i, "").trim() || "Markdown 记事";
}

function stripLeadingHeading(markdown, title) {
  const normalized = String(markdown || "").replace(/^\n+/, "");
  const match = /^#\s+(.+?)(?:\n+|$)/.exec(normalized);
  if (!match) return normalized.trim();
  if (title && match[1].trim() !== title.trim()) return normalized.trim();
  return normalized.slice(match[0].length).trim();
}

function markdownToPlainText(markdown) {
  return String(markdown || "")
    .replace(/!\[([^\]]*)]\([^)]+\)/g, "$1")
    .replace(/<color:#[0-9A-Fa-f]{6}>|<\/color>/g, "")
    .replace(/<center>|<\/center>/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^[-*]\s+/gm, "")
    .replace(/^\d+\.\s+/gm, "")
    .replace(/\*\*|__|`/g, "")
    .trim();
}

function parseNoteFile(content, fallbackId, options = {}) {
  const source = String(content || "").replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const fileName = options.fileName || "";
  const fileUpdatedAt = Number(options.updatedAt) || Date.now();
  const androidHeader = /^<!--\s*quyang-note\s*\n([\s\S]*?)\n-->\n?/i.exec(source);
  const yamlHeader = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(source);

  if (androidHeader) {
    const values = metadataLines(androidHeader[1]);
    const title = decodeBase64Url(values.get("title")).trim() || fileNameTitle(fileName);
    const plainBody = source.slice(androidHeader[0].length);
    const bodyMarkdown = repairOversizedImageCaptions(
      stripLeadingHeading(plainBody, title)
    );
    return {
      id: normalizedNoteId(values.get("id") || fallbackId, fileName),
      title,
      bodyMarkdown,
      bodyText: markdownToPlainText(bodyMarkdown),
      createdAt: Number(values.get("created-at")) || fileUpdatedAt,
      updatedAt: Number(values.get("updated-at")) || fileUpdatedAt,
      starred: values.get("starred") === "true",
      pinned: values.get("pinned") === "true",
      trashed: values.get("trashed") === "true",
      folderId: values.get("folder-id") || null,
      attachments: [],
      remoteFileName: fileName
    };
  }

  if (yamlHeader) {
    const values = frontmatterValues(yamlHeader[1]);
    const encodedBody = values.get("bodyMarkdownBase64") || "";
    const legacyBody = values.get("bodyHtmlBase64")
      ? Buffer.from(values.get("bodyHtmlBase64"), "base64").toString("utf8")
      : "";
    const plainBody = source.slice(yamlHeader[0].length);
    const decodedBody = encodedBody
      ? Buffer.from(encodedBody, "base64").toString("utf8")
      : plainBody;
    const title = String(unquote(values.get("title") || "\"\"")).trim() ||
      fileNameTitle(fileName);
    const bodyMarkdown = repairOversizedImageCaptions(
      decodedBody
        ? (encodedBody ? decodedBody.trim() : stripLeadingHeading(decodedBody, title))
        : legacyBody
    );
    return {
      id: normalizedNoteId(
        unquote(values.get("id") || JSON.stringify(fallbackId || "")),
        fileName
      ),
      title,
      bodyMarkdown,
      ...(legacyBody && !encodedBody ? { bodyHtml: legacyBody } : {}),
      bodyText: markdownToPlainText(bodyMarkdown),
      createdAt: Number(values.get("createdAt")) || fileUpdatedAt,
      updatedAt: Number(values.get("updatedAt")) || fileUpdatedAt,
      starred: values.get("starred") === "true",
      pinned: values.get("pinned") === "true",
      trashed: values.get("trashed") === "true",
      folderId: unquote(values.get("folderId") || "null"),
      attachments: [],
      remoteFileName: fileName
    };
  }

  const heading = /^#\s+(.+?)(?:\n+|$)/.exec(source);
  const title = heading?.[1]?.trim() || fileNameTitle(fileName);
  const bodyMarkdown = repairOversizedImageCaptions(
    heading
      ? source.slice(heading[0].length).trim()
      : source.trim()
  );
  return {
    id: normalizedNoteId(fallbackId, fileName),
    title,
    bodyMarkdown,
    bodyText: markdownToPlainText(bodyMarkdown),
    createdAt: fileUpdatedAt,
    updatedAt: fileUpdatedAt,
    starred: false,
    pinned: false,
    trashed: false,
    folderId: null,
    attachments: [],
    remoteFileName: fileName
  };
}

function propertyValue(block, name) {
  const pattern = new RegExp(
    `<(?:[A-Za-z0-9_-]+:)?${name}[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${name}>`,
    "i"
  );
  return unescapeXml(pattern.exec(block)?.[1] || "").trim();
}

function relativeRemotePath(rootUrl, targetUrl) {
  if (targetUrl.origin !== rootUrl.origin) return null;
  try {
    const rootPath = decodeURIComponent(rootUrl.pathname).replace(/\/+$/, "") + "/";
    const targetPath = decodeURIComponent(targetUrl.pathname);
    if (!targetPath.startsWith(rootPath)) return null;
    return targetPath.slice(rootPath.length).replace(/\/+$/, "");
  } catch {
    return null;
  }
}

async function propfindDirectory(config, directoryUrl) {
  const body = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getcontenttype/>
    <d:getlastmodified/>
    <d:getetag/>
  </d:prop>
</d:propfind>`;
  let response = await request(config, directoryUrl, {
    method: "PROPFIND",
    headers: {
      Depth: "1",
      "Content-Type": "application/xml; charset=utf-8"
    },
    body
  });
  if ([400, 415, 501].includes(response.status)) {
    response = await request(config, directoryUrl, {
      method: "PROPFIND",
      headers: { Depth: "1" }
    });
  }
  return response;
}

async function listRemoteFiles(config) {
  const queue = [config.rootUrl];
  const visitedDirectories = new Set();
  const filesByPath = new Map();

  while (queue.length > 0 && visitedDirectories.size < MAX_REMOTE_DIRECTORIES) {
    const directoryUrl = queue.shift();
    const directoryKey = directoryUrl.toString();
    if (visitedDirectories.has(directoryKey)) continue;
    visitedDirectories.add(directoryKey);

    const response = await propfindDirectory(config, directoryUrl);
    if (response.status === 404) continue;
    await ensureText(response, "读取 WebDAV 目录");
    const xml = await response.text();
    const responseBlocks = [...xml.matchAll(
      /<(?:[A-Za-z0-9_-]+:)?response[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?response>/gi
    )];

    for (const match of responseBlocks) {
      const block = match[1];
      const hrefMatch = /<(?:[A-Za-z0-9_-]+:)?href[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?href>/i
        .exec(block);
      if (!hrefMatch) continue;
      const href = unescapeXml(hrefMatch[1]).trim();
      let targetUrl;
      try {
        targetUrl = new URL(href, directoryUrl);
      } catch {
        continue;
      }
      const relativePath = relativeRemotePath(config.rootUrl, targetUrl);
      if (relativePath == null) continue;
      const isDirectory = targetUrl.pathname.endsWith("/") ||
        /<(?:[A-Za-z0-9_-]+:)?collection(?:\s[^>]*)?>/i.test(block);
      if (isDirectory) {
        if (relativePath && targetUrl.toString() !== directoryUrl.toString()) {
          queue.push(targetUrl);
        }
        continue;
      }
      const contentType = propertyValue(block, "getcontenttype").split(";")[0].toLowerCase();
      const isTextNote = /\.(?:md|markdown|txt)$/i.test(relativePath) ||
        contentType === "text/markdown" ||
        contentType === "text/plain";
      if (!isTextNote || filesByPath.size >= MAX_REMOTE_FILES) continue;
      filesByPath.set(relativePath, {
        fileName: relativePath,
        url: targetUrl.toString(),
        updatedAt: Date.parse(propertyValue(block, "getlastmodified")) || 0,
        fingerprint: [
          propertyValue(block, "getetag"),
          propertyValue(block, "getlastmodified"),
          propertyValue(block, "getcontentlength")
        ].filter(Boolean).join("|") || relativePath
      });
    }
  }

  return [...filesByPath.values()];
}

async function downloadRemoteNotes(config) {
  const files = await listRemoteFiles(config);
  const notes = [];
  for (const file of files) {
    const response = await request(config, file.url, { method: "GET" });
    await ensureText(response, `下载便签“${file.fileName}”`);
    const fallbackId = /^note-([^/]+)\.md$/i.exec(file.fileName)?.[1]
      ?.replace(/%2F/gi, "_");
    const note = parseNoteFile(await response.text(), fallbackId, {
      fileName: file.fileName,
      updatedAt: file.updatedAt
    });
    if (note) {
      notes.push({
        ...note,
        remoteFileName: file.fileName,
        remoteFingerprint: file.fingerprint,
        remoteUpdatedAt: file.updatedAt
      });
    }
    await waitForRequestSpacing();
  }
  return notes;
}

function encodeRelativeRemotePath(value) {
  return String(value || "")
    .split("/")
    .filter((segment) => segment && segment !== "." && segment !== "..")
    .map(encodeURIComponent)
    .join("/");
}

function defaultNoteFileName(noteId) {
  const safeId = String(noteId || crypto.randomUUID())
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, "_");
  return `note-${safeId}.md`;
}

async function uploadNote(config, note, preferredFileName) {
  const relativeFileName = preferredFileName || defaultNoteFileName(note.id);
  const target = new URL(encodeRelativeRemotePath(relativeFileName), config.rootUrl);
  const response = await request(config, target, {
    method: "PUT",
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
    body: buildFrontmatter(note)
  });
  await ensureText(response, `上传便签“${note.title || "无标题"}”`);
}

async function testConnection(input) {
  const config = normalizeConfig(input);
  const response = await request(config, config.rootUrl, { method: "OPTIONS" });
  if (!response.ok && ![405, 501].includes(response.status)) {
    await ensureText(response, "WebDAV 连接测试");
  }
  await ensureDirectory(config);
  return {
    ok: true,
    rootUrl: config.rootUrl.toString()
  };
}

async function syncNotes(input, localNotes, previousStates = {}) {
  const config = normalizeConfig(input);
  await ensureDirectory(config);
  const files = await listRemoteFiles(config);
  const localById = new Map();
  for (const sourceNote of localNotes || []) {
    const fileName = sourceNote.remoteFileName ||
      defaultNoteFileName(sourceNote.id);
    const note = {
      ...sourceNote,
      id: normalizedNoteId(sourceNote.id, fileName)
    };
    const existing = localById.get(note.id);
    if (!existing || Number(note.updatedAt) >= Number(existing.updatedAt)) {
      if (existing) note.remoteFileName ||= existing.remoteFileName;
      localById.set(note.id, note);
    }
  }
  const normalizedLocalNotes = deduplicateLocalNotes([...localById.values()]);
  const activeLocalNotes = normalizedLocalNotes.filter((note) => !note.trashed);
  const localByRemoteName = new Map(
    activeLocalNotes
      .filter((note) => note.remoteFileName)
      .map((note) => [note.remoteFileName, note])
  );
  const allLocalByRemoteName = new Map(
    normalizedLocalNotes
      .filter((note) => note.remoteFileName)
      .map((note) => [note.remoteFileName, note])
  );
  const preferredRemoteNameById = new Map(
    normalizedLocalNotes
      .filter((note) => note.remoteFileName)
      .map((note) => [String(note.id), note.remoteFileName])
  );
  const remoteSnapshots = new Map();
  const duplicateRemoteFiles = new Set();
  const remoteNamesToDelete = new Set();
  const remoteFilesByName = new Map(
    files.map((file) => [file.fileName, file])
  );
  for (const note of normalizedLocalNotes) {
    if (
      note.trashed &&
      note.remoteFileName &&
      remoteFilesByName.has(note.remoteFileName)
    ) {
      remoteNamesToDelete.add(note.remoteFileName);
    }
  }
  for (const [fileName, state] of Object.entries(previousStates || {})) {
    const remote = remoteFilesByName.get(fileName);
    if (
      remote &&
      !allLocalByRemoteName.has(fileName) &&
      state?.fingerprint === remote.fingerprint
    ) {
      remoteNamesToDelete.add(fileName);
    }
  }
  let downloaded = 0;

  function snapshotRank(snapshot) {
    if (
      preferredRemoteNameById.get(String(snapshot.note.id)) ===
      snapshot.remoteFileName
    ) {
      return 2;
    }
    return snapshot.remoteFileName ===
      defaultNoteFileName(snapshot.note.id) ? 1 : 0;
  }

  function keepRemoteSnapshot(snapshot) {
    const existing = remoteSnapshots.get(String(snapshot.note.id));
    if (!existing) {
      remoteSnapshots.set(String(snapshot.note.id), snapshot);
      return;
    }
    const rankDifference = snapshotRank(snapshot) - snapshotRank(existing);
    if (
      rankDifference > 0 ||
      (
        rankDifference === 0 &&
        Number(snapshot.updatedAt) >= Number(existing.updatedAt)
      )
    ) {
      duplicateRemoteFiles.add(existing.remoteFileName);
      remoteSnapshots.set(String(snapshot.note.id), snapshot);
    } else {
      duplicateRemoteFiles.add(snapshot.remoteFileName);
    }
  }

  for (const file of files) {
    if (remoteNamesToDelete.has(file.fileName)) continue;
    const local = localByRemoteName.get(file.fileName);
    const state = previousStates?.[file.fileName];
    if (
      local &&
      state?.fingerprint === file.fingerprint &&
      state.syncedContentHash &&
      state.syncedContentHash === noteContentHash(local)
    ) {
      keepRemoteSnapshot({
        note: local,
        updatedAt: Number(state.remoteUpdatedAt) || Number(local.updatedAt),
        remoteFileName: file.fileName,
        fingerprint: file.fingerprint,
        contentHash: state.syncedContentHash
      });
      continue;
    }

    const response = await request(config, file.url, { method: "GET" });
    await ensureText(response, `下载便签“${file.fileName}”`);
    const fallbackId = /^note-([^/]+)\.md$/i.exec(file.fileName)?.[1]
      ?.replace(/%2F/gi, "_");
    const note = parseNoteFile(await response.text(), fallbackId, {
      fileName: file.fileName,
      updatedAt: file.updatedAt
    });
    if (note) {
      keepRemoteSnapshot({
        note,
        updatedAt: Number(note.updatedAt) || file.updatedAt,
        remoteFileName: file.fileName,
        fingerprint: file.fingerprint,
        contentHash: noteContentHash(note)
      });
      downloaded++;
    }
    await waitForRequestSpacing();
  }

  const remoteByContent = new Map();
  for (const snapshot of [...remoteSnapshots.values()]) {
    const contentHash = noteSyncContentHash(snapshot.note);
    if (!contentHash) continue;
    const existing = remoteByContent.get(contentHash);
    if (!existing) {
      remoteByContent.set(contentHash, snapshot);
      continue;
    }
    const existingPreferred =
      preferredRemoteNameById.get(String(existing.note.id)) ===
      existing.remoteFileName;
    const snapshotPreferred =
      preferredRemoteNameById.get(String(snapshot.note.id)) ===
      snapshot.remoteFileName;
    const keepSnapshot =
      (snapshotPreferred && !existingPreferred) ||
      (
        snapshotPreferred === existingPreferred &&
        Number(snapshot.updatedAt) >= Number(existing.updatedAt)
      );
    if (keepSnapshot) {
      duplicateRemoteFiles.add(existing.remoteFileName);
      remoteSnapshots.delete(String(existing.note.id));
      remoteByContent.set(contentHash, snapshot);
    } else {
      duplicateRemoteFiles.add(snapshot.remoteFileName);
      remoteSnapshots.delete(String(snapshot.note.id));
    }
  }

  const supersededLocalIds = new Set();
  const supersededLocalFileNames = new Set();
  for (const note of activeLocalNotes) {
    const contentHash = noteSyncContentHash(note);
    const remote = contentHash ? remoteByContent.get(contentHash) : null;
    if (!remote || String(remote.note.id) === String(note.id)) continue;
    if (Number(note.updatedAt) > Number(remote.updatedAt)) {
      remoteSnapshots.delete(String(remote.note.id));
      remoteByContent.set(contentHash, {
        ...remote,
        note,
        updatedAt: Number(note.updatedAt),
        contentHash: noteContentHash(note)
      });
      note.remoteFileName = remote.remoteFileName;
      duplicateRemoteFiles.delete(remote.remoteFileName);
    } else {
      supersededLocalIds.add(String(note.id));
      if (note.remoteFileName) {
        supersededLocalFileNames.add(note.remoteFileName);
      }
    }
  }

  const remoteDeletedLocalNotes = new Map();
  for (const note of activeLocalNotes) {
    if (supersededLocalIds.has(String(note.id))) continue;
    const fileName = note.remoteFileName;
    if (!fileName || remoteFilesByName.has(fileName)) continue;
    const state = previousStates?.[fileName];
    if (!state) continue;
    const localUnchanged = state.syncedContentHash
      ? state.syncedContentHash === noteContentHash(note)
      : Number(state.localUpdatedAt) === Number(note.updatedAt);
    if (!localUnchanged) continue;
    remoteDeletedLocalNotes.set(String(note.id), {
      ...note,
      trashed: true,
      deletedAt: Date.now(),
      updatedAt: Date.now()
    });
  }

  const mergedById = new Map();
  const notesToUpload = [];

  for (const note of normalizedLocalNotes) {
    if (supersededLocalIds.has(String(note.id))) continue;
    const remoteDeleted = remoteDeletedLocalNotes.get(String(note.id));
    if (remoteDeleted) {
      mergedById.set(String(note.id), remoteDeleted);
      continue;
    }
    if (note.trashed) {
      mergedById.set(String(note.id), note);
      continue;
    }
    const remote = remoteSnapshots.get(String(note.id));
    if (!remote || Number(note.updatedAt) > Number(remote.updatedAt)) {
      mergedById.set(String(note.id), note);
      notesToUpload.push(note);
    } else {
      mergedById.set(String(note.id), remote.note);
    }
  }
  for (const remote of remoteSnapshots.values()) {
    if (!mergedById.has(String(remote.note.id))) {
      mergedById.set(String(remote.note.id), remote.note);
    }
  }

  const merged = [...mergedById.values()];
  let uploaded = 0;
  const nextStates = { ...(previousStates || {}) };
  for (const note of normalizedLocalNotes) {
    if (note.trashed && note.remoteFileName) {
      delete nextStates[note.remoteFileName];
    }
  }
  for (const note of remoteDeletedLocalNotes.values()) {
    if (note.remoteFileName) delete nextStates[note.remoteFileName];
  }
  for (const fileName of supersededLocalFileNames) {
    delete nextStates[fileName];
  }
  for (const note of notesToUpload) {
    const snapshot = remoteSnapshots.get(String(note.id));
    const remoteFileName = note.remoteFileName ||
      snapshot?.remoteFileName ||
      defaultNoteFileName(note.id);
    note.remoteFileName = remoteFileName;
    await uploadNote(config, note, remoteFileName);
    uploaded++;
    nextStates[remoteFileName] = {
      fingerprint: "",
      remoteUpdatedAt: Number(note.updatedAt),
      localUpdatedAt: Number(note.updatedAt),
      syncedContentHash: noteContentHash(note)
    };
    await waitForRequestSpacing();
  }
  for (const snapshot of remoteSnapshots.values()) {
    const mergedNote = mergedById.get(String(snapshot.note.id));
    nextStates[snapshot.remoteFileName] = {
      fingerprint: snapshot.fingerprint,
      remoteUpdatedAt: snapshot.updatedAt,
      localUpdatedAt: Number(mergedNote?.updatedAt) || snapshot.updatedAt,
      syncedContentHash: noteContentHash(mergedNote || snapshot.note)
    };
  }
  const retainedRemoteNames = new Set(
    [...remoteSnapshots.values()].map((snapshot) => snapshot.remoteFileName)
  );
  let deduplicated = 0;
  let deletedRemote = 0;
  const namesToDelete = new Set([
    ...duplicateRemoteFiles,
    ...remoteNamesToDelete
  ]);
  for (const fileName of namesToDelete) {
    if (retainedRemoteNames.has(fileName)) continue;
    const response = await request(config, new URL(
      encodeRelativeRemotePath(fileName),
      config.rootUrl
    ), { method: "DELETE" });
    if (!response.ok && response.status !== 404) {
      await ensureText(response, `删除重复便签“${fileName}”`);
    }
    delete nextStates[fileName];
    if (remoteNamesToDelete.has(fileName)) {
      deletedRemote++;
    } else {
      deduplicated++;
    }
    await waitForRequestSpacing();
  }

  return {
    notes: merged,
    uploaded,
    downloaded,
    deletedRemote,
    trashedLocal: remoteDeletedLocalNotes.size,
    deduplicated,
    remoteFiles: files.length,
    states: nextStates,
    rootUrl: config.rootUrl.toString(),
    syncedAt: Date.now()
  };
}

async function downloadNotes(input) {
  const config = normalizeConfig(input);
  await ensureDirectory(config);
  return {
    notes: await downloadRemoteNotes(config),
    rootUrl: config.rootUrl.toString(),
    syncedAt: Date.now()
  };
}

module.exports = {
  SYNC_INTERVAL_MILLIS,
  testConnection,
  syncNotes,
  downloadNotes,
  buildFrontmatter,
  parseNoteFile,
  deduplicateLocalNotes,
  repairOversizedImageCaptionsInNotes,
  stableNoteIdForFileName
};
