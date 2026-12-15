// Sessions fail closed without TOKEN_ENCRYPTION_KEY; files are written encrypted; legacy plaintext still reads.
import fs from "fs"; import os from "os"; import path from "path"; import assert from "assert";
const { readSessionFile, writeSessionFile, parseSessionFileText } = await import("../src/lib/seo/geo/sessionFile.js");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geosess-"));
const st = { cookies: [{ name: "a", value: "secret-cookie" }], origins: [] };
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };
delete process.env.TOKEN_ENCRYPTION_KEY;
const p1 = path.join(dir, "x.json");
let threw = false; try { await writeSessionFile(p1, st); } catch (e) { threw = /TOKEN_ENCRYPTION_KEY/.test(e.message); }
ok(threw, "write without key throws"); ok(!fs.existsSync(p1), "no file written without key");
const legacy = path.join(dir, "legacy.json"); fs.writeFileSync(legacy, JSON.stringify(st));
ok((await readSessionFile(legacy))?.cookies?.[0]?.value === "secret-cookie", "legacy plaintext reads");
process.env.TOKEN_ENCRYPTION_KEY = "test-key-for-session-files-only-0123456789";
await writeSessionFile(p1, st);
const raw = fs.readFileSync(p1, "utf8");
ok(!raw.includes("secret-cookie") && JSON.parse(raw).enc, "file is ciphertext");
ok((fs.statSync(p1).mode & 0o777) === 0o600, "file mode 600");
ok((await readSessionFile(p1))?.cookies?.[0]?.value === "secret-cookie", "encrypted round trip");
ok(parseSessionFileText("not json") === null && parseSessionFileText('{"enc":"garbage"}') === null, "bad input -> null");
const src = fs.readFileSync("src/lib/seo/geo/sessions.js", "utf8");
ok(!/return \{ storageState \};/.test(src), "no plaintext fallback in Mongo save");
fs.rmSync(dir, { recursive: true, force: true });
console.log(`test-geo-session-encrypt: ${n} passed, 0 failed`);
