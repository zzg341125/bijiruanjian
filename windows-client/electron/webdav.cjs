const crypto = require("node:crypto");

const USER_AGENT = "QuyangNotes-Windows/0.11.46";
const SYNC_INTERVAL_MILLIS = 10 * 60_000;
const REQUEST_SPACING_MILLIS = 250;
const TRAFFIC_QUOTA_COOLDOWN_MILLIS = 6 * 60 * 60_000;
const MAX_REMOTE_DIRECTORIES = 100;
const MAX_REMOTE_FILES = 5_000;
const SYNC_INDEX_FILE = ".quyang-sync-index.json";
const SYNC_INDEX_VERSION = 1;
const DELETED_SYNC_HASH = "__deleted__";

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
  const safeTitle = String(note.title || "").replace(/[\r\n]+/g, " ").trim();
  const displayTitle = safeTitle || "无标题";
  const encodeValue = (value) => Buffer.from(String(value || ""), "utf8")
    .toString("base64url");
  return [
    "<!-- quyang-note",
    "version=1",
    `id=${note.id}`,
    `title=${encodeValue(safeTitle)}`,
    "format=MARKDOWN",
    `folder-id=${note.folderId || ""}`,
    "folder-name=",
    "folder-color=0",
    `tags=${encodeValue(note.tags)}`,
    `color=${Number(note.color) || 4294505706}`,
    `pinned=${Boolean(note.pinned)}`,
    `starred=${Boolean(note.starred)}`,
    `trashed=${Boolean(note.trashed)}`,
    `created-at=${Number(note.createdAt) || Date.now()}`,
    `updated-at=${Number(note.updatedAt) || Date.now()}`,
    `deleted-at=${note.deletedAt == null ? "" : Number(note.deletedAt)}`,
    "reminder-at=",
    "-->",
    "",
    `# ${displayTitle}`,
    "",
    String(markdown || "").trimEnd(),
    ""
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
  const title = String(note?.title || "").trim();
  const body = normalizeSyncBody(note?.bodyMarkdown || "");
  if (!title && !body.trim()) return "";
  return crypto.createHash("sha256")
    .update(title, "utf8")
    .update("\u0000", "utf8")
    .update(body, "utf8")
    .digest("hex");
}

function normalizeSyncBody(value) {
  return String(value || "")
    .replace(/\r\n?/g, "\n")
    .trim();
}

function noteSyncVersionHash(note) {
  if (!note || note.trashed) return DELETED_SYNC_HASH;
  const canonical = [
    String(note.title || "").trim(),
    normalizeSyncBody(note.bodyMarkdown || ""),
    Boolean(note.starred) ? "1" : "0",
    Boolean(note.pinned) ? "1" : "0",
    note.folderId == null ? "" : String(note.folderId),
    String(note.tags || "")
  ].join("\u0000");
  return crypto.createHash("sha256")
    .update(canonical, "utf8")
    .digest("hex");
}

function emptySyncIndex() {
  return {
    version: SYNC_INDEX_VERSION,
    revision: "",
    updatedAt: 0,
    notes: {}
  };
}

function normalizeSyncIndex(value) {
  const index = emptySyncIndex();
  if (!value || typeof value !== "object") return index;
  index.revision = String(value.revision || "");
  index.updatedAt = Number(value.updatedAt) || 0;
  for (const [id, source] of Object.entries(value.notes || {})) {
    const normalizedId = String(source?.id || id || "").trim();
    if (!normalizedId) continue;
    index.notes[normalizedId] = {
      id: normalizedId,
      fileName: String(source?.fileName || "").trim(),
      fingerprint: String(source?.fingerprint || ""),
      contentHash: String(source?.contentHash || ""),
      versionHash: String(source?.versionHash || ""),
      format: String(source?.format || ""),
      updatedAt: Number(source?.updatedAt) || 0,
      deleted: Boolean(source?.deleted),
      deletedAt: Number(source?.deletedAt) || 0
    };
  }
  return index;
}

function finalizeSyncIndex(notes) {
  const index = emptySyncIndex();
  const sortedEntries = Object.values(notes || {})
    .map((note) => ({
      id: String(note.id),
      fileName: String(note.fileName || ""),
      fingerprint: String(note.fingerprint || ""),
      contentHash: String(note.contentHash || ""),
      versionHash: String(note.versionHash || ""),
      format: String(note.format || ""),
      updatedAt: Number(note.updatedAt) || 0,
      deleted: Boolean(note.deleted),
      deletedAt: Number(note.deletedAt) || 0
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  for (const entry of sortedEntries) {
    index.notes[entry.id] = entry;
  }
  index.updatedAt = Math.max(0, ...sortedEntries.map((entry) =>
    entry.deleted ? entry.deletedAt || entry.updatedAt : entry.updatedAt
  ));
  index.revision = crypto.createHash("sha256")
    .update(JSON.stringify(sortedEntries), "utf8")
    .digest("hex");
  return index;
}

function syncIndexUrl(config) {
  return new URL(SYNC_INDEX_FILE, config.rootUrl);
}

async function readSyncIndex(config) {
  const response = await request(config, syncIndexUrl(config), { method: "GET" });
  if (response.status === 404) return emptySyncIndex();
  await ensureText(response, "读取同步索引");
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("同步索引已损坏，为避免误删便签已停止同步");
  }
  if (parsed?.version != null && Number(parsed.version) !== SYNC_INDEX_VERSION) {
    throw new Error(`同步索引版本不受支持：${parsed.version}`);
  }
  return normalizeSyncIndex(parsed);
}

async function writeSyncIndex(config, value) {
  const index = finalizeSyncIndex(value);
  const response = await request(config, syncIndexUrl(config), {
    method: "PUT",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(index, null, 2)
  });
  await ensureText(response, "保存同步索引");
  return index;
}

function syncDecision(baseHash, localHash, remoteHash, localUpdatedAt, remoteUpdatedAt) {
  if (localHash === remoteHash) return "same";
  const hasBase = Boolean(baseHash);
  const localChanged = hasBase
    ? localHash !== baseHash
    : localHash !== DELETED_SYNC_HASH;
  const remoteChanged = hasBase
    ? remoteHash !== baseHash
    : remoteHash !== DELETED_SYNC_HASH;
  if (localChanged !== remoteChanged) {
    return localChanged ? "local" : "remote";
  }
  if (localChanged && remoteChanged) {
    if (localHash === DELETED_SYNC_HASH) return "local";
    if (remoteHash === DELETED_SYNC_HASH) return "local";
  }
  if (
    localHash !== DELETED_SYNC_HASH &&
    remoteHash !== DELETED_SYNC_HASH &&
    Number(localUpdatedAt) !== Number(remoteUpdatedAt)
  ) {
    return Number(localUpdatedAt) > Number(remoteUpdatedAt) ? "local" : "remote";
  }
  return String(localHash || "").localeCompare(String(remoteHash || "")) >= 0
    ? "local"
    : "remote";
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
      tags: decodeBase64Url(values.get("tags")),
      attachments: [],
      remoteFileName: fileName,
      sourceFormat: "quyang-note"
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
      tags: values.get("tagsBase64")
        ? Buffer.from(values.get("tagsBase64"), "base64").toString("utf8")
        : "",
      attachments: [],
      remoteFileName: fileName,
      sourceFormat: "yaml"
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
    remoteFileName: fileName,
    sourceFormat: "markdown"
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
      if (relativePath === SYNC_INDEX_FILE) continue;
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

function uniqueNoteFileName(preferredFileName, title, noteId, usedFileNames) {
  const used = usedFileNames instanceof Set
    ? usedFileNames
    : new Set(usedFileNames || []);
  const preferred = String(preferredFileName || "").trim();
  if (preferred && !used.has(preferred)) return preferred;
  const base = String(title || "")
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, "_")
    .trim()
    .replace(/[ .]+$/g, "")
    .slice(0, 80) || `note-${noteId}`;
  const safeId = String(noteId || crypto.randomUUID())
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, "_");
  let candidate = `${base} (${safeId}).md`;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base} (${safeId}-${suffix}).md`;
    suffix++;
  }
  return candidate;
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

async function syncNotes(input, localNotes, previousStates = {}, previousIndex = null) {
  const config = normalizeConfig(input);
  await ensureDirectory(config);
  const files = await listRemoteFiles(config);
  const baseIndex = normalizeSyncIndex(previousIndex);
  const remoteIndex = await readSyncIndex(config);
  const remoteFilesByName = new Map(files.map((file) => [file.fileName, file]));

  const localById = new Map();
  for (const sourceNote of localNotes || []) {
    const fileName = sourceNote.remoteFileName || defaultNoteFileName(sourceNote.id);
    const note = {
      ...sourceNote,
      id: normalizedNoteId(sourceNote.id, fileName)
    };
    const existing = localById.get(note.id);
    if (!existing || Number(note.updatedAt) >= Number(existing.updatedAt)) {
      if (existing && !note.remoteFileName) note.remoteFileName = existing.remoteFileName;
      localById.set(note.id, note);
    }
  }
  const normalizedLocalNotes = deduplicateLocalNotes([...localById.values()]);
  const localSnapshotById = new Map(
    normalizedLocalNotes.map((note) => [String(note.id), note])
  );
  if (Object.keys(baseIndex.notes).length === 0) {
    for (const [fileName, state] of Object.entries(previousStates || {})) {
      const note = normalizedLocalNotes.find((candidate) =>
        candidate.remoteFileName === fileName
      );
      if (!note) continue;
      const unchanged = state?.syncedContentHash
        ? state.syncedContentHash === noteSyncContentHash(note)
        : Number(state?.localUpdatedAt) === Number(note.updatedAt);
      if (!unchanged) continue;
      baseIndex.notes[String(note.id)] = {
        id: String(note.id),
        fileName,
        fingerprint: state?.syncedContentHash ? String(state?.fingerprint || "") : "",
        contentHash: noteSyncContentHash(note),
        versionHash: noteSyncVersionHash(note),
        updatedAt: Number(state?.remoteUpdatedAt) || Number(note.updatedAt),
        deleted: false,
        deletedAt: 0
      };
    }
  }
  const activeLocalNotes = normalizedLocalNotes.filter((note) => !note.trashed);
  if (
    baseIndex.revision &&
    baseIndex.notes &&
    Object.keys(baseIndex.notes).length > 0 &&
    remoteIndex.notes &&
    Object.keys(remoteIndex.notes).length === 0 &&
    files.length === 0 &&
    activeLocalNotes.length > 0
  ) {
    throw new Error(
      "同步已暂停：远端目录为空，但本地仍有便签。请检查 WebDAV 地址后重试。"
    );
  }
  const localByRemoteName = new Map(
    activeLocalNotes
      .filter((note) => note.remoteFileName)
      .map((note) => [note.remoteFileName, note])
  );
  const tombstoneByRemoteName = new Map(
    normalizedLocalNotes
      .filter((note) => note.trashed && note.remoteFileName)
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
  const parsedRemoteFileNames = new Set();
  let downloaded = 0;

  function snapshotRank(snapshot) {
    if (
      preferredRemoteNameById.get(String(snapshot.note.id)) ===
      snapshot.remoteFileName
    ) {
      return 2;
    }
    return snapshot.remoteFileName === defaultNoteFileName(snapshot.note.id) ? 1 : 0;
  }

  function keepRemoteSnapshot(snapshot) {
    const id = String(snapshot.note.id);
    const existing = remoteSnapshots.get(id);
    if (!existing) {
      remoteSnapshots.set(id, snapshot);
      return;
    }
    const rankDifference = snapshotRank(snapshot) - snapshotRank(existing);
    if (
      rankDifference > 0 ||
      (rankDifference === 0 && Number(snapshot.updatedAt) >= Number(existing.updatedAt))
    ) {
      duplicateRemoteFiles.add(existing.remoteFileName);
      remoteSnapshots.set(id, snapshot);
    } else {
      duplicateRemoteFiles.add(snapshot.remoteFileName);
    }
  }

  async function readRemoteSnapshot(file, expectedId = "") {
    const response = await request(config, file.url, { method: "GET" });
    await ensureText(response, `下载便签“${file.fileName}”`);
    const fallbackId = /^note-([^/]+)\.md$/i.exec(file.fileName)?.[1]
      ?.replace(/%2F/gi, "_");
    const note = parseNoteFile(await response.text(), fallbackId, {
      fileName: file.fileName,
      updatedAt: file.updatedAt
    });
    if (!note) return null;
    // The unified Markdown header is authoritative. Older Windows indexes
    // may contain IDs rounded across the JavaScript number boundary.
    if (expectedId && note.sourceFormat !== "quyang-note") {
      note.id = normalizedNoteId(expectedId, file.fileName);
    }
    return {
      note,
      updatedAt: Number(note.updatedAt) || file.updatedAt,
      remoteFileName: file.fileName,
      fingerprint: file.fingerprint,
      contentHash: noteSyncContentHash(note),
      versionHash: noteSyncVersionHash(note),
      format: note.sourceFormat || ""
    };
  }

  const indexedFileNames = new Set();
  for (const entry of Object.values(remoteIndex.notes)) {
    if (entry.deleted) continue;
    const file = remoteFilesByName.get(entry.fileName);
    if (!file) continue;
    indexedFileNames.add(file.fileName);
    const local = localByRemoteName.get(file.fileName) ||
      localSnapshotById.get(String(entry.id));
    if (
      local &&
      !local.trashed &&
      entry.fingerprint &&
      entry.fingerprint === file.fingerprint &&
      entry.versionHash === noteSyncVersionHash(local)
    ) {
      keepRemoteSnapshot({
        note: { ...local, id: entry.id, remoteFileName: file.fileName },
        updatedAt: Number(entry.updatedAt) || Number(local.updatedAt),
        remoteFileName: file.fileName,
        fingerprint: file.fingerprint,
        contentHash: entry.contentHash || noteSyncContentHash(local),
        versionHash: entry.versionHash,
        format: entry.format || ""
      });
    } else {
      const snapshot = await readRemoteSnapshot(file, entry.id);
      if (snapshot) keepRemoteSnapshot(snapshot);
      downloaded++;
      await waitForRequestSpacing();
    }
  }

  if (Object.keys(remoteIndex.notes).length === 0) {
    for (const entry of Object.values(baseIndex.notes)) {
      if (entry.deleted || indexedFileNames.has(entry.fileName)) continue;
      const file = remoteFilesByName.get(entry.fileName);
      if (!file) continue;
      indexedFileNames.add(file.fileName);
      if (tombstoneByRemoteName.has(file.fileName)) {
        remoteNamesToDelete.add(file.fileName);
        continue;
      }
      const local = localByRemoteName.get(file.fileName) ||
        localSnapshotById.get(String(entry.id));
      if (
        local &&
        !local.trashed &&
        entry.fingerprint &&
        entry.fingerprint === file.fingerprint &&
        entry.versionHash === noteSyncVersionHash(local)
      ) {
        keepRemoteSnapshot({
          note: { ...local, id: entry.id, remoteFileName: file.fileName },
          updatedAt: Number(entry.updatedAt) || Number(local.updatedAt),
          remoteFileName: file.fileName,
          fingerprint: file.fingerprint,
          contentHash: entry.contentHash || noteSyncContentHash(local),
          versionHash: entry.versionHash,
          format: entry.format || ""
        });
      } else {
        const snapshot = await readRemoteSnapshot(file, entry.id);
        if (snapshot) keepRemoteSnapshot(snapshot);
        downloaded++;
        await waitForRequestSpacing();
      }
    }
  }

  for (const file of files) {
    if (indexedFileNames.has(file.fileName)) continue;
    const localTombstone = tombstoneByRemoteName.get(file.fileName);
    if (localTombstone) {
      remoteNamesToDelete.add(file.fileName);
      continue;
    }
    const snapshot = await readRemoteSnapshot(file);
    if (snapshot) {
      keepRemoteSnapshot(snapshot);
      parsedRemoteFileNames.add(file.fileName);
    }
    downloaded++;
    await waitForRequestSpacing();
  }

  const supersededRemoteIds = new Set();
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
      preferredRemoteNameById.get(String(existing.note.id)) === existing.remoteFileName;
    const snapshotPreferred =
      preferredRemoteNameById.get(String(snapshot.note.id)) === snapshot.remoteFileName;
    const keepSnapshot =
      (snapshotPreferred && !existingPreferred) ||
      (
        snapshotPreferred === existingPreferred &&
        Number(snapshot.updatedAt) >= Number(existing.updatedAt)
      );
    if (keepSnapshot) {
      duplicateRemoteFiles.add(existing.remoteFileName);
      supersededRemoteIds.add(String(existing.note.id));
      remoteSnapshots.delete(String(existing.note.id));
      remoteByContent.set(contentHash, snapshot);
    } else {
      duplicateRemoteFiles.add(snapshot.remoteFileName);
      supersededRemoteIds.add(String(snapshot.note.id));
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
      supersededRemoteIds.add(String(remote.note.id));
      remoteByContent.set(contentHash, {
        ...remote,
        note: { ...note, remoteFileName: remote.remoteFileName },
        updatedAt: Number(note.updatedAt),
        versionHash: noteSyncVersionHash(note)
      });
      note.remoteFileName = remote.remoteFileName;
      duplicateRemoteFiles.delete(remote.remoteFileName);
    } else {
      supersededLocalIds.add(String(note.id));
      if (note.remoteFileName) supersededLocalFileNames.add(note.remoteFileName);
    }
  }

  const unionIds = new Set([
    ...Object.keys(baseIndex.notes),
    ...Object.keys(remoteIndex.notes),
    ...remoteSnapshots.keys(),
    ...supersededRemoteIds,
    ...normalizedLocalNotes.map((note) => String(note.id)),
    ...supersededLocalIds
  ]);
  const mergedById = new Map();
  const finalIndexNotes = {};
  const notesToUpload = [];
  let trashedLocal = 0;
  let deduplicated = 0;

  for (const id of unionIds) {
    if (supersededRemoteIds.has(id)) {
      const old = remoteIndex.notes[id] || baseIndex.notes[id];
      if (old?.fileName && remoteFilesByName.has(old.fileName)) {
        duplicateRemoteFiles.add(old.fileName);
      }
      continue;
    }
    if (supersededLocalIds.has(id)) continue;

    const localNote = localSnapshotById.get(id) || null;
    const remoteSnapshot = remoteSnapshots.get(id) || null;
    const localHash = localNote
      ? noteSyncVersionHash(localNote)
      : DELETED_SYNC_HASH;
    const remoteHash = remoteSnapshot
      ? noteSyncVersionHash(remoteSnapshot.note)
      : DELETED_SYNC_HASH;
    const base = baseIndex.notes[id] || null;
    const baseHash = base
      ? (base.deleted ? DELETED_SYNC_HASH : base.versionHash)
      : "";
    const decision = syncDecision(
      baseHash,
      localHash,
      remoteHash,
      Number(localNote?.updatedAt) || 0,
      Number(remoteSnapshot?.updatedAt) || Number(remoteIndex.notes[id]?.updatedAt) || 0
    );
    const oldFileName = remoteSnapshot?.remoteFileName ||
      remoteIndex.notes[id]?.fileName ||
      base?.fileName ||
      localNote?.remoteFileName ||
      "";

    if (decision === "local") {
      if (localNote && !localNote.trashed) {
        const remoteFileName = localNote.remoteFileName ||
          remoteSnapshot?.remoteFileName ||
          defaultNoteFileName(id);
        const note = { ...localNote, remoteFileName };
        notesToUpload.push(note);
        mergedById.set(id, note);
      } else {
        const deletedAt = Number(localNote?.deletedAt) ||
          Number(remoteIndex.notes[id]?.deletedAt) ||
          Date.now();
        if (localNote) {
          mergedById.set(id, {
            ...localNote,
            trashed: true,
            deletedAt,
            updatedAt: deletedAt,
            remoteFileName: oldFileName
          });
        }
        finalIndexNotes[id] = {
          id,
          fileName: oldFileName,
          fingerprint: "",
          contentHash: "",
          versionHash: DELETED_SYNC_HASH,
          updatedAt: deletedAt,
          deleted: true,
          deletedAt
        };
        if (oldFileName && remoteFilesByName.has(oldFileName)) {
          remoteNamesToDelete.add(oldFileName);
        }
      }
      continue;
    }

    if (decision === "remote") {
      if (remoteSnapshot) {
        mergedById.set(id, {
          ...remoteSnapshot.note,
          remoteFileName: remoteSnapshot.remoteFileName
        });
      } else if (localNote && !localNote.trashed) {
        const note = {
          ...localNote,
          trashed: true,
          deletedAt: Date.now(),
          updatedAt: Date.now(),
          remoteFileName: oldFileName
        };
        mergedById.set(id, note);
        trashedLocal++;
        if (oldFileName) remoteNamesToDelete.add(oldFileName);
      }
      continue;
    }

    if (localNote) {
      mergedById.set(id, {
        ...localNote,
        remoteFileName: remoteSnapshot?.remoteFileName || localNote.remoteFileName
      });
    } else if (remoteSnapshot) {
      mergedById.set(id, {
        ...remoteSnapshot.note,
        remoteFileName: remoteSnapshot.remoteFileName
      });
    }
  }

  const uploadIds = new Set(notesToUpload.map((note) => String(note.id)));
  for (const [id, note] of mergedById) {
    if (note.trashed || uploadIds.has(id)) continue;
    const snapshot = remoteSnapshots.get(id);
    const format = snapshot?.format || remoteIndex.notes[id]?.format || "";
    if (format === "quyang-note") continue;
    note.remoteFileName = note.remoteFileName ||
      snapshot?.remoteFileName ||
      remoteIndex.notes[id]?.fileName ||
      defaultNoteFileName(id);
    notesToUpload.push(note);
    uploadIds.add(id);
  }

  let uploaded = 0;
  const assignedUploadNames = new Set();
  for (const note of notesToUpload) {
    const id = String(note.id);
    const snapshot = remoteSnapshots.get(id);
    const oldFileName = snapshot?.remoteFileName || remoteIndex.notes[id]?.fileName || "";
    const usedRemoteNames = new Set([
      ...files.map((file) => file.fileName),
      ...assignedUploadNames
    ]);
    if (oldFileName) usedRemoteNames.delete(oldFileName);
    const remoteFileName = uniqueNoteFileName(
      note.remoteFileName || oldFileName,
      note.title,
      note.id,
      usedRemoteNames
    );
    note.remoteFileName = remoteFileName;
    assignedUploadNames.add(remoteFileName);
    await uploadNote(config, note, remoteFileName);
    uploaded++;
    if (oldFileName && oldFileName !== remoteFileName) {
      remoteNamesToDelete.add(oldFileName);
    }
    finalIndexNotes[id] = {
      id,
      fileName: remoteFileName,
      fingerprint: "",
      contentHash: noteSyncContentHash(note),
      versionHash: noteSyncVersionHash(note),
      format: "quyang-note",
      updatedAt: Number(note.updatedAt) || Date.now(),
      deleted: false,
      deletedAt: 0
    };
    await waitForRequestSpacing();
  }

  for (const [id, note] of mergedById) {
    if (finalIndexNotes[id]) continue;
    if (note.trashed) {
      const deletedAt = Number(note.deletedAt) || Date.now();
      finalIndexNotes[id] = {
        id,
        fileName: note.remoteFileName || "",
        fingerprint: "",
        contentHash: "",
        versionHash: DELETED_SYNC_HASH,
        updatedAt: deletedAt,
        deleted: true,
        deletedAt
      };
      continue;
    }
    const snapshot = remoteSnapshots.get(id);
    const remoteFileName = note.remoteFileName || snapshot?.remoteFileName ||
      remoteIndex.notes[id]?.fileName || defaultNoteFileName(id);
    note.remoteFileName = remoteFileName;
    finalIndexNotes[id] = {
      id,
      fileName: remoteFileName,
      fingerprint: snapshot?.fingerprint || remoteIndex.notes[id]?.fingerprint || "",
      contentHash: noteSyncContentHash(note),
      versionHash: noteSyncVersionHash(note),
      format: "quyang-note",
      updatedAt: Number(note.updatedAt) || Number(snapshot?.updatedAt) || Date.now(),
      deleted: false,
      deletedAt: 0
    };
  }

  for (const id of supersededLocalIds) {
    const note = localSnapshotById.get(id);
    if (note?.remoteFileName && remoteFilesByName.has(note.remoteFileName)) {
      duplicateRemoteFiles.add(note.remoteFileName);
    }
  }

  for (const id of unionIds) {
    if (finalIndexNotes[id] || mergedById.has(id)) continue;
    const previous = remoteIndex.notes[id] || baseIndex.notes[id];
    if (!previous?.fileName && !previous?.deleted) continue;
    const deletedAt = Number(previous.deletedAt) || Date.now();
    finalIndexNotes[id] = {
      id,
      fileName: previous.fileName || "",
      fingerprint: "",
      contentHash: "",
      versionHash: DELETED_SYNC_HASH,
      updatedAt: deletedAt,
      deleted: true,
      deletedAt
    };
  }

  const nextIndex = await writeSyncIndex(config, finalIndexNotes);
  const retainedRemoteNames = new Set(
    Object.values(finalIndexNotes)
      .filter((entry) => !entry.deleted && entry.fileName)
      .map((entry) => entry.fileName)
  );
  let deletedRemote = 0;
  const namesToDelete = new Set([
    ...remoteNamesToDelete,
    ...duplicateRemoteFiles
  ]);
  for (const fileName of namesToDelete) {
    if (!fileName || retainedRemoteNames.has(fileName)) continue;
    const response = await request(config, new URL(
      encodeRelativeRemotePath(fileName),
      config.rootUrl
    ), { method: "DELETE" });
    if (!response.ok && response.status !== 404) {
      await ensureText(response, `删除便签“${fileName}”`);
    }
    if (duplicateRemoteFiles.has(fileName)) {
      deduplicated++;
    } else if (!parsedRemoteFileNames.has(fileName)) {
      deletedRemote++;
    }
    await waitForRequestSpacing();
  }

  const merged = [...mergedById.values()];
  const nextStates = {};
  for (const entry of Object.values(nextIndex.notes)) {
    if (entry.deleted || !entry.fileName) continue;
    const note = mergedById.get(entry.id);
    nextStates[entry.fileName] = {
      fingerprint: entry.fingerprint,
      remoteUpdatedAt: entry.updatedAt,
      localUpdatedAt: Number(note?.updatedAt) || entry.updatedAt,
      syncedContentHash: entry.contentHash
    };
  }
  return {
    notes: merged,
    uploaded,
    downloaded,
    deletedRemote,
    trashedLocal,
    deduplicated,
    remoteFiles: files.length,
    states: nextStates,
    index: nextIndex,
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
  noteSyncContentHash,
  noteSyncVersionHash,
  syncDecision,
  repairOversizedImageCaptionsInNotes,
  stableNoteIdForFileName,
  uniqueNoteFileName
};
