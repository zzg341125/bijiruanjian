const assert = require("node:assert/strict");
const http = require("node:http");
const { test } = require("node:test");
const {
  deduplicateLocalNotes,
  buildFrontmatter,
  noteSyncContentHash,
  noteSyncVersionHash,
  parseNoteFile,
  repairOversizedImageCaptionsInNotes,
  stableNoteIdForFileName,
  syncDecision,
  syncNotes,
  uniqueNoteFileName
} = require("../electron/webdav.cjs");
const { normalizeColorMarkup } = require("../src/markdown-utils.js");

function encodedTitle(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

function respondSyncIndex(request, response) {
  if (request.url !== "/notes/.quyang-sync-index.json") return false;
  response.writeHead(request.method === "PUT" ? 201 : 404).end();
  return true;
}

test("parses the Android quyang-note Markdown format", () => {
  const note = parseNoteFile(
    [
      "<!-- quyang-note",
      "version=1",
      "id=42",
      `title=${encodedTitle("会议记录")}`,
      "created-at=1700000000000",
      "updated-at=1700000002000",
      "starred=true",
      "pinned=false",
      "trashed=false",
      "-->",
      "",
      "# 会议记录",
      "",
      "## 结论",
      "",
      "- 继续推进"
    ].join("\n"),
    "",
    { fileName: "会议记录.md", updatedAt: 1700000001000 }
  );

  assert.equal(note.id, "42");
  assert.equal(note.title, "会议记录");
  assert.equal(note.bodyMarkdown, "## 结论\n\n- 继续推进");
  assert.equal(note.updatedAt, 1700000002000);
  assert.equal(note.starred, true);
  assert.equal(note.remoteFileName, "会议记录.md");
});

test("writes notes in the same quyang-note Markdown format as Android", () => {
  const source = {
    id: "42",
    title: "统一格式",
    bodyMarkdown: "第一行\n\n- 第二行",
    bodyText: "",
    tags: "测试",
    folderId: null,
    pinned: true,
    starred: false,
    trashed: false,
    createdAt: 1000,
    updatedAt: 2000,
    deletedAt: null
  };

  const markdown = buildFrontmatter(source);
  const parsed = parseNoteFile(markdown, "", { fileName: "统一格式.md" });

  assert.match(markdown, /^<!-- quyang-note\n/);
  assert.doesNotMatch(markdown, /^---\n/);
  assert.equal(parsed.id, "42");
  assert.equal(parsed.title, "统一格式");
  assert.equal(parsed.bodyMarkdown, "第一行\n\n- 第二行");
  assert.equal(parsed.tags, "测试");
});

test("imports ordinary Markdown without proprietary metadata", () => {
  const note = parseNoteFile(
    "# 旧笔记\n\n第一段\n\n- 第二段",
    "",
    { fileName: "旧笔记.md", updatedAt: 1700000003000 }
  );

  assert.equal(note.title, "旧笔记");
  assert.equal(note.bodyMarkdown, "第一段\n\n- 第二段");
  assert.equal(note.updatedAt, 1700000003000);
  assert.equal(note.id, stableNoteIdForFileName("旧笔记.md"));
});

test("uses the same stable numeric ID as Android for external files", () => {
  assert.equal(
    stableNoteIdForFileName("note-windows-uuid.md"),
    "4611686018902050693"
  );
  assert.equal(
    stableNoteIdForFileName("旧笔记.md"),
    "9223372036478030882"
  );
});

test("keeps exact 64-bit note IDs as decimal strings", () => {
  const firstId = "9223372036430622111";
  const secondId = "9223372036430622222";
  const makeNote = (id, title) => parseNoteFile(
    [
      "<!-- quyang-note",
      "version=1",
      `id=${id}`,
      `title=${encodedTitle(title)}`,
      "updated-at=2000",
      "trashed=false",
      "-->",
      "",
      `# ${title}`,
      "",
      title
    ].join("\n"),
    "",
    { fileName: `${title}.md` }
  );

  const first = makeNote(firstId, "精确 ID 一");
  const second = makeNote(secondId, "精确 ID 二");

  assert.equal(first.id, firstId);
  assert.equal(second.id, secondId);
  assert.notEqual(first.id, second.id);
});

test("allocates a unique remote file name when a title is already used", () => {
  assert.equal(
    uniqueNoteFileName(
      "事故中队垫钱.md",
      "事故中队垫钱",
      "9223372036430622111",
      new Set(["事故中队垫钱.md"])
    ),
    "事故中队垫钱 (9223372036430622111).md"
  );
});

test("strips unsupported browser colors from pasted Markdown", () => {
  const source = [
    "<color:#000000>Nextcloud</color><color:#808080> </color>",
    "<color:#000000>URL:</color><color:#808080> </color>",
    "<color:#000000>http:/</color><color:#000000>/192</color>",
    "<color:#000000>.</color><color:#6400C8>168</color>",
    "<color:#000000>.</color><color:#6400C8>100</color>",
    "<color:#000000>.</color><color:#6400C8>1</color>",
    "<color:#000000>:8088</color>"
  ].join("");

  assert.equal(
    normalizeColorMarkup(source),
    "Nextcloud URL: http://192.168.100.1:8088"
  );
});

test("keeps supported colors, merges adjacent runs, and flattens nesting", () => {
  const source =
    "<color:#C34C4C><color:#3F65A8>蓝</color>红</color>" +
    "<color:#c34c4c>色</color>";

  assert.equal(
    normalizeColorMarkup(source),
    "<color:#3F65A8>蓝</color><color:#C34C4C>红色</color>"
  );
});

test("keeps the exact Markdown ID when an older index contains a rounded ID", async () => {
  const exactId = "9223372036430622111";
  const roundedId = "9223372036430622000";
  const server = http.createServer((request, response) => {
    if (request.method === "MKCOL") {
      response.writeHead(405).end();
      return;
    }
    if (request.method === "PROPFIND") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/notes/</d:href></d:response>
          <d:response>
            <d:href>/notes/%E4%BA%8B%E6%95%85%E4%B8%AD%E9%98%9F%E5%9E%AB%E9%92%B1.md</d:href>
            <d:propstat><d:prop><d:resourcetype/><d:getetag>"exact"</d:getetag></d:prop></d:propstat>
          </d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "GET" && request.url.endsWith(".quyang-sync-index.json")) {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        version: 1,
        revision: "old-windows-index",
        notes: {
          [roundedId]: {
            id: roundedId,
            fileName: "事故中队垫钱.md",
            versionHash: "old",
            updatedAt: 1000
          }
        }
      }));
      return;
    }
    if (request.method === "GET") {
      response.writeHead(200, { "Content-Type": "text/markdown" }).end([
        "<!-- quyang-note",
        "version=1",
        `id=${exactId}`,
        `title=${encodedTitle("事故中队垫钱")}`,
        "updated-at=2000",
        "trashed=false",
        "-->",
        "",
        "# 事故中队垫钱",
        "",
        "精确 ID 正文"
      ].join("\n"));
      return;
    }
    if (request.method === "PUT") {
      response.writeHead(201).end();
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const result = await syncNotes(
      { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
      [],
      {},
      {
        revision: "old-windows-index",
        notes: {
          [roundedId]: {
            id: roundedId,
            fileName: "事故中队垫钱.md",
            versionHash: "old",
            updatedAt: 1000
          }
        }
      }
    );

    assert.equal(result.notes.length, 1);
    assert.equal(result.notes[0].id, exactId);
    assert.equal(result.notes[0].bodyMarkdown, "精确 ID 正文");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("uses the same canonical hashes and three-way decisions as Android", () => {
  const note = {
    title: "同步测试",
    bodyMarkdown: "第一行\r\n第二行\n",
    starred: false,
    pinned: true,
    folderId: null,
    tags: ""
  };

  assert.equal(
    noteSyncContentHash(note),
    "8d2f051ed138da1f97b6d753f7c5145dc2f51c262e33522895e4c4d1dd5ab1b7"
  );
  assert.equal(
    noteSyncVersionHash(note),
    "ef88b984563c5b4b15c2ca9416382953dcec2e1bcfc6d1e5e67c01d8d180f248"
  );
  assert.equal(syncDecision("base", "local", "base", 200, 100), "local");
  assert.equal(syncDecision("base", "base", "remote", 100, 200), "remote");
  assert.equal(syncDecision("base", "local", "remote", 100, 200), "remote");
  assert.equal(
    syncDecision("base", "__deleted__", "remote", 100, 200),
    "local"
  );
});

test("repairs explosively escaped image captions", () => {
  const notes = [{
    bodyMarkdown: `![screenshot${"\\".repeat(100_000)}](data:image/png;base64,AA==)`
  }];

  assert.equal(repairOversizedImageCaptionsInNotes(notes), 1);
  assert.equal(
    notes[0].bodyMarkdown,
    "![图片](data:image/png;base64,AA==)"
  );
});

test("keeps same-title notes when their remote files differ", () => {
  const result = deduplicateLocalNotes([
    {
      id: "1",
      title: "同名便签",
      remoteFileName: "同名便签.md",
      bodyMarkdown: "旧正文",
      updatedAt: 1000,
      trashed: false
    },
    {
      id: "2",
      title: "同名便签",
      remoteFileName: "同名便签.md",
      bodyMarkdown: "新正文",
      updatedAt: 2000,
      trashed: false
    },
    {
      id: "3",
      title: "同名便签",
      remoteFileName: "另一个文件.md",
      bodyMarkdown: "不同文件",
      updatedAt: 1500,
      trashed: false
    }
  ]);

  assert.equal(result.length, 2);
  assert.equal(result[0].id, "2");
  assert.equal(result[1].id, "3");
  assert.equal(result[1].remoteFileName, "另一个文件.md");
});

test("normalizes Windows UUID notes to the same ID used by Android", async () => {
  const fileName = "note-windows-uuid.md";
  const stableId = stableNoteIdForFileName(fileName);
  const server = http.createServer((request, response) => {
    if (respondSyncIndex(request, response)) return;
    if (request.method === "MKCOL") {
      response.writeHead(405).end();
      return;
    }
    if (request.method === "PROPFIND") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/notes/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/notes/${fileName}</d:href>
            <d:propstat><d:prop>
              <d:resourcetype/>
              <d:getetag>"stable-id"</d:getetag>
            </d:prop></d:propstat>
          </d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "GET") {
      response.writeHead(200, { "Content-Type": "text/markdown" }).end([
        "<!-- quyang-note",
        "version=1",
        `id=${stableId}`,
        `title=${encodedTitle("统一身份")}`,
        "created-at=1000",
        "updated-at=2000",
        "trashed=false",
        "-->",
        "",
        "# 统一身份",
        "",
        "远端正文"
      ].join("\n"));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const result = await syncNotes(
      { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
      [
        {
          id: "windows-uuid",
          remoteFileName: fileName,
          title: "统一身份",
          bodyMarkdown: "旧正文",
          bodyText: "旧正文",
          createdAt: 1000,
          updatedAt: 1000,
          starred: false,
          pinned: false,
          trashed: false,
          folderId: null,
          attachments: []
        },
        {
          id: stableId,
          remoteFileName: fileName,
          title: "统一身份",
          bodyMarkdown: "重复正文",
          bodyText: "重复正文",
          createdAt: 1000,
          updatedAt: 500,
          starred: false,
          pinned: false,
          trashed: false,
          folderId: null,
          attachments: []
        }
      ]
    );

    assert.equal(result.notes.length, 1);
    assert.equal(result.notes[0].id, stableId);
    assert.equal(result.uploaded, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("downloads matching fingerprints when the stored content hash is missing", async () => {
  const fileName = "2026年12月份亡人事故.md";
  let getCount = 0;
  const server = http.createServer((request, response) => {
    if (respondSyncIndex(request, response)) return;
    if (request.method === "MKCOL") {
      response.writeHead(405).end();
      return;
    }
    if (request.method === "PROPFIND") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/notes/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/notes/${encodeURIComponent(fileName)}</d:href>
            <d:propstat><d:prop><d:resourcetype/><d:getetag>"same"</d:getetag></d:prop></d:propstat>
          </d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "GET") {
      getCount++;
      response.writeHead(200, { "Content-Type": "text/markdown" }).end([
        "<!-- quyang-note",
        "version=1",
        "id=42",
        `title=${encodedTitle("2026年12月份亡人事故")}`,
        "created-at=1000",
        "updated-at=2000",
        "trashed=false",
        "-->",
        "",
        "# 2026年12月份亡人事故",
        "",
        "Android 修改后的正文"
      ].join("\n"));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const localNote = {
      id: "42",
      remoteFileName: fileName,
      title: "2026年12月份亡人事故",
      bodyMarkdown: "Windows 旧正文",
      bodyText: "Windows 旧正文",
      createdAt: 1000,
      updatedAt: 2000,
      starred: false,
      pinned: false,
      trashed: false,
      folderId: null,
      attachments: []
    };
    const previousStates = {
      [fileName]: {
        fingerprint: "\"same\"",
        remoteUpdatedAt: 2000,
        localUpdatedAt: 2000
      }
    };
    const result = await syncNotes(
      { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
      [localNote],
      previousStates
    );

    assert.equal(getCount, 1);
    assert.equal(result.notes[0].bodyMarkdown, "Android 修改后的正文");
    assert.match(result.states[fileName].syncedContentHash, /^[0-9a-f]{64}$/);

    await syncNotes(
      { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
      result.notes,
      result.states,
      result.index
    );
    assert.equal(getCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("deleting a local note removes the remote file but keeps a trash record", async () => {
  const fileName = "准备删除的便签.md";
  let deleteCount = 0;
  let getCount = 0;
  const server = http.createServer((request, response) => {
    if (respondSyncIndex(request, response)) return;
    if (request.method === "MKCOL") {
      response.writeHead(405).end();
      return;
    }
    if (request.method === "PROPFIND") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/notes/</d:href></d:response>
          <d:response>
            <d:href>/notes/${encodeURIComponent(fileName)}</d:href>
            <d:propstat><d:prop><d:resourcetype/><d:getetag>"delete-me"</d:getetag></d:prop></d:propstat>
          </d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "GET") {
      getCount++;
      response.writeHead(500).end();
      return;
    }
    if (request.method === "DELETE") {
      deleteCount++;
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const result = await syncNotes(
      { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
      [{
        id: "42",
        remoteFileName: fileName,
        title: "准备删除的便签",
        bodyMarkdown: "正文",
        bodyText: "正文",
        createdAt: 1000,
        updatedAt: 2000,
        deletedAt: 3000,
        starred: false,
        pinned: false,
        trashed: true,
        folderId: null,
        attachments: []
      }],
      {
        [fileName]: {
          fingerprint: "\"delete-me\"",
          remoteUpdatedAt: 2000,
          localUpdatedAt: 2000
        }
      }
    );

    assert.equal(getCount, 0);
    assert.equal(deleteCount, 1);
    assert.equal(result.deletedRemote, 1);
    assert.equal(result.notes.length, 1);
    assert.equal(result.notes[0].trashed, true);
    assert.equal(result.states[fileName], undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("remote deletion moves an unchanged local note to trash without re-uploading", async () => {
  const fileName = "Android已删除.md";
  let putCount = 0;
  const server = http.createServer((request, response) => {
    if (respondSyncIndex(request, response)) return;
    if (request.method === "MKCOL") {
      response.writeHead(405).end();
      return;
    }
    if (request.method === "PROPFIND") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/notes/</d:href></d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "PUT") putCount++;
    response.writeHead(201).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const result = await syncNotes(
      { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
      [{
        id: "42",
        remoteFileName: fileName,
        title: "Android已删除",
        bodyMarkdown: "正文",
        bodyText: "正文",
        createdAt: 1000,
        updatedAt: 2000,
        starred: false,
        pinned: false,
        trashed: false,
        folderId: null,
        attachments: []
      }],
      {
        [fileName]: {
          fingerprint: "\"previous\"",
          remoteUpdatedAt: 2000,
          localUpdatedAt: 2000
        }
      }
    );

    assert.equal(putCount, 0);
    assert.equal(result.trashedLocal, 1);
    assert.equal(result.states[fileName], undefined);
    assert.equal(result.notes.length, 1);
    assert.equal(result.notes[0].trashed, true);
    assert.ok(result.notes[0].deletedAt);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("pauses instead of deleting local notes when a published cloud index disappears", async () => {
  let notePutCount = 0;
  const server = http.createServer((request, response) => {
    if (respondSyncIndex(request, response)) return;
    if (request.method === "MKCOL") {
      response.writeHead(405).end();
      return;
    }
    if (request.method === "PROPFIND") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/notes/</d:href></d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "PUT") notePutCount++;
    response.writeHead(201).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    await assert.rejects(
      () => syncNotes(
        { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
        [{
          id: "42",
          remoteFileName: "测试.md",
          title: "测试",
          bodyMarkdown: "正文",
          updatedAt: 2000,
          starred: false,
          pinned: false,
          trashed: false,
          folderId: null,
          tags: ""
        }],
        {},
        {
          revision: "published",
          notes: {
            42: {
              id: "42",
              fileName: "测试.md",
              versionHash: "old",
              updatedAt: 2000
            }
          }
        }
      ),
      /同步已暂停/
    );
    assert.equal(notePutCount, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("removes duplicate remote files that represent the same note", async () => {
  let deleteCount = 0;
  const server = http.createServer((request, response) => {
    if (respondSyncIndex(request, response)) return;
    if (request.method === "MKCOL") {
      response.writeHead(405).end();
      return;
    }
    if (request.method === "PROPFIND") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/notes/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/notes/note-42.md</d:href>
            <d:propstat><d:prop><d:resourcetype/><d:getetag>"one"</d:getetag></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/notes/重复便签.md</d:href>
            <d:propstat><d:prop><d:resourcetype/><d:getetag>"two"</d:getetag></d:prop></d:propstat>
          </d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "GET") {
      const title = request.url.includes("note-42") ? "第一份" : "第二份";
      response.writeHead(200, { "Content-Type": "text/markdown" }).end([
        "<!-- quyang-note",
        "version=1",
        "id=42",
        `title=${encodedTitle("同一便签")}`,
        "created-at=1000",
        "updated-at=2000",
        "trashed=false",
        "-->",
        "",
        `# 同一便签`,
        "",
        title
      ].join("\n"));
      return;
    }
    if (request.method === "DELETE") {
      deleteCount++;
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const result = await syncNotes(
      { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
      []
    );

    assert.equal(result.notes.length, 1);
    assert.equal(result.notes[0].remoteFileName, "note-42.md");
    assert.equal(result.remoteFiles, 2);
    assert.equal(deleteCount, 1);
    assert.equal(result.deduplicated, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("keeps all remote files when titles are identical but IDs differ", async () => {
  let deleteCount = 0;
  const server = http.createServer((request, response) => {
    if (respondSyncIndex(request, response)) return;
    if (request.method === "MKCOL") {
      response.writeHead(405).end();
      return;
    }
    if (request.method === "PROPFIND") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/notes/</d:href></d:response>
          <d:response>
            <d:href>/notes/旧同名.md</d:href>
            <d:propstat><d:prop><d:resourcetype/><d:getetag>"old"</d:getetag></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/notes/新同名.md</d:href>
            <d:propstat><d:prop><d:resourcetype/><d:getetag>"new"</d:getetag></d:prop></d:propstat>
          </d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "GET") {
      const newer = decodeURIComponent(request.url).includes("新同名");
      response.writeHead(200, { "Content-Type": "text/markdown" }).end([
        "<!-- quyang-note",
        "version=1",
        `id=${newer ? "42" : "41"}`,
        `title=${encodedTitle("同名便签")}`,
        "created-at=1000",
        `updated-at=${newer ? "2000" : "1500"}`,
        "trashed=false",
        "-->",
        "",
        "# 同名便签",
        "",
        newer ? "新正文" : "旧正文"
      ].join("\n"));
      return;
    }
    if (request.method === "DELETE") {
      deleteCount++;
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const result = await syncNotes(
      { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
      []
    );

    assert.equal(result.notes.length, 2);
    assert.deepEqual(
      result.notes.map((note) => note.bodyMarkdown).sort(),
      ["新正文", "旧正文"].sort()
    );
    assert.equal(deleteCount, 0);
    assert.equal(result.deduplicated, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("merges different IDs when title and content are identical", async () => {
  let deleteCount = 0;
  const server = http.createServer((request, response) => {
    if (respondSyncIndex(request, response)) return;
    if (request.method === "MKCOL") {
      response.writeHead(405).end();
      return;
    }
    if (request.method === "PROPFIND") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/notes/</d:href></d:response>
          <d:response><d:href>/notes/副本A.md</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>"a"</d:getetag></d:prop></d:propstat></d:response>
          <d:response><d:href>/notes/副本B.md</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>"b"</d:getetag></d:prop></d:propstat></d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "GET") {
      const id = decodeURIComponent(request.url).includes("副本A") ? "1" : "2";
      response.writeHead(200, { "Content-Type": "text/markdown" }).end([
        "<!-- quyang-note",
        "version=1",
        `id=${id}`,
        `title=${encodedTitle("内容相同")}`,
        "created-at=1000",
        "updated-at=2000",
        "trashed=false",
        "-->",
        "",
        "# 内容相同",
        "",
        "完全相同的正文"
      ].join("\n"));
      return;
    }
    if (request.method === "DELETE") {
      deleteCount++;
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const result = await syncNotes(
      { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
      []
    );

    assert.equal(result.notes.length, 1);
    assert.equal(result.notes[0].bodyMarkdown, "完全相同的正文");
    assert.equal(deleteCount, 1);
    assert.equal(result.deduplicated, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("sync imports Markdown files from the WebDAV root and subdirectories", async () => {
  let getCount = 0;
  const server = http.createServer((request, response) => {
    if (respondSyncIndex(request, response)) return;
    if (request.method === "MKCOL") {
      response.writeHead(405).end();
      return;
    }
    if (request.method === "PROPFIND" && request.url === "/notes/") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/notes/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/notes/note-win.md</d:href>
            <d:propstat><d:prop>
              <d:resourcetype/>
              <d:getlastmodified>Wed, 22 Nov 2023 10:00:00 GMT</d:getlastmodified>
            </d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/notes/%E6%97%A7%E7%AC%94%E8%AE%B0.md</d:href>
            <d:propstat><d:prop>
              <d:resourcetype/>
              <d:getlastmodified>Wed, 22 Nov 2023 10:01:00 GMT</d:getlastmodified>
            </d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/notes/%E5%B7%A5%E4%BD%9C/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "PROPFIND" && request.url === "/notes/%E5%B7%A5%E4%BD%9C/") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/notes/%E5%B7%A5%E4%BD%9C/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/notes/%E5%B7%A5%E4%BD%9C/%E6%97%A5%E5%B8%B8.md</d:href>
            <d:propstat><d:prop>
              <d:resourcetype/>
              <d:getlastmodified>Wed, 22 Nov 2023 10:02:00 GMT</d:getlastmodified>
            </d:prop></d:propstat>
          </d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "GET") getCount++;
    if (request.method === "GET" && request.url === "/notes/old.md") {
      response.writeHead(200, { "Content-Type": "text/markdown" }).end("# 旧格式\n\n同步正文");
      return;
    }
    if (request.method === "GET" && request.url === "/notes/note-win.md") {
      response.writeHead(200, { "Content-Type": "text/markdown" }).end([
        "---",
        "id: win-1",
        'title: "Windows 笔记"',
        "createdAt: 1700000000000",
        "updatedAt: 1700000001000",
        "starred: false",
        "pinned: false",
        "trashed: false",
        "folderId: null",
        `bodyMarkdownBase64: ${Buffer.from("Markdown 正文", "utf8").toString("base64")}`,
        "---",
        "",
        "Markdown 正文"
      ].join("\n"));
      return;
    }
    if (request.method === "GET" && request.url === "/notes/%E6%97%A7%E7%AC%94%E8%AE%B0.md") {
      response.writeHead(200, { "Content-Type": "text/markdown" }).end("# 旧笔记\n\n第一段");
      return;
    }
    if (request.method === "GET" && request.url === "/notes/%E5%B7%A5%E4%BD%9C/%E6%97%A5%E5%B8%B8.md") {
      response.writeHead(200, { "Content-Type": "text/markdown" }).end("# 日常\n\n子目录内容");
      return;
    }
    if (request.method === "PUT") {
      response.writeHead(201).end();
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const result = await syncNotes(
      { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
      []
    );
    assert.equal(result.downloaded, 3);
    assert.equal(result.uploaded, 3);
    assert.equal(getCount, 3);
    assert.deepEqual(
      result.notes.map((note) => note.title).sort(),
      ["Windows 笔记", "旧笔记", "日常"].sort()
    );

  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("sync reports Jianguoyun traffic quota exhaustion as a rate limit", async () => {
  let getCount = 0;
  let putCount = 0;
  const server = http.createServer((request, response) => {
    if (respondSyncIndex(request, response)) return;
    if (request.method === "MKCOL") {
      response.writeHead(405).end();
      return;
    }
    if (request.method === "PROPFIND") {
      response.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/notes/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/notes/cookie.md</d:href>
            <d:propstat><d:prop>
              <d:resourcetype/>
              <d:getcontentlength>1307000</d:getcontentlength>
            </d:prop></d:propstat>
          </d:response>
        </d:multistatus>
      `);
      return;
    }
    if (request.method === "GET") {
      getCount++;
      response.writeHead(403, { "Content-Type": "application/xml; charset=utf-8" }).end(`
        <d:error xmlns:d="DAV:" xmlns:s="http://ns.jianguoyun.com">
          <s:exception>TrafficRateExhausted</s:exception>
          <s:message>The downstream traffic rate is exhausted. The free rate is 9 while you want to consume 1307</s:message>
        </d:error>
      `);
      return;
    }
    if (request.method === "PUT") putCount++;
    response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    await assert.rejects(
      () => syncNotes(
        { fileUrl: `http://127.0.0.1:${port}/notes/`, username: "u", password: "p" },
        []
      ),
      (error) => {
        assert.equal(error.status, 403);
        assert.equal(error.rateLimited, true);
        assert.equal(error.trafficRateExhausted, true);
        assert.match(error.message, /下载流量额度已耗尽/);
        return true;
      }
    );
    assert.equal(getCount, 1);
    assert.equal(putCount, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
