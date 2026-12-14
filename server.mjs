import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(root, "data");
const uploadDir = path.join(root, "uploads");
const contentPath = path.join(dataDir, "content.json");
const adminPath = path.join(dataDir, "admin.json");
const port = Number(process.env.PORT) || 5173;
const maxUpload = 15 * 1024 * 1024;

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(uploadDir, { recursive: true });

const sessions = new Map();

const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2));

const send = (res, status, body, headers = {}) => {
  const payload = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": typeof body === "string" || Buffer.isBuffer(body) ? (headers["Content-Type"] || "text/plain; charset=utf-8") : "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers
  });
  res.end(payload);
};

const readBody = async (req, limit = maxUpload) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error("File is too large");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

const cookie = (req) => {
  const header = req.headers.cookie || "";
  const match = header.match(/(?:^|;\s*)ob_admin=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : "";
};

const isAuthed = (req) => sessions.has(cookie(req));

const sameOrigin = (req) => {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
};

const hashPassword = (password, salt = crypto.randomBytes(16).toString("hex")) => {
  const hash = crypto.scryptSync(password, salt, 32).toString("hex");
  return { salt, hash };
};

const passwordOk = (password, record) => {
  const hash = crypto.scryptSync(password, record.salt, 32);
  const saved = Buffer.from(record.hash, "hex");
  return hash.length === saved.length && crypto.timingSafeEqual(hash, saved);
};

const setSession = (res) => {
  const token = crypto.randomBytes(24).toString("hex");
  sessions.set(token, Date.now());
  res.setHeader("Set-Cookie", `ob_admin=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`);
  return token;
};

const safeSrc = (value) => /^(assets|uploads)\/[A-Za-z0-9._-]+$/.test(value);

const cleanText = (value, max) => String(value || "").trim().slice(0, max);

const cleanContent = (input) => {
  const links = input.links || {};
  const about = input.about || {};
  const portraits = Array.isArray(input.portraits) ? input.portraits.slice(0, 3) : [];
  const gallery = Array.isArray(input.gallery) ? input.gallery.slice(0, 80) : [];
  const image = (item, fallbackAlt) => {
    const src = cleanText(item?.src, 180);
    if (!safeSrc(src)) {
      const error = new Error("Use an uploaded photo or an existing site image");
      error.status = 400;
      throw error;
    }
    return { src, alt: cleanText(item?.alt, 180) || fallbackAlt };
  };
  while (portraits.length < 3) portraits.push({ src: "", alt: "" });
  return {
    links: {
      phone: cleanText(links.phone, 30),
      email: cleanText(links.email, 120),
      instagram: cleanText(links.instagram, 200),
      instagramLabel: cleanText(links.instagramLabel, 80),
      whatsapp: cleanText(links.whatsapp, 200),
      portraitCredit: cleanText(links.portraitCredit, 80),
      portraitCreditUrl: cleanText(links.portraitCreditUrl, 200)
    },
    about: {
      ...image(about, "Wedding photograph"),
      label: cleanText(about.label, 80) || "Wedding portrait"
    },
    portraits: portraits.map((item, index) => image(item, `Portrait ${index + 1}`)),
    gallery: gallery.map((item) => image(item, "Wedding photograph"))
  };
};

const imageKind = (buffer) => {
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpg";
  if (buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return "png";
  if (buffer.length > 6 && buffer.subarray(0, 3).toString() === "GIF") return "gif";
  if (buffer.length > 12 && buffer.subarray(0, 4).toString() === "RIFF" && buffer.subarray(8, 12).toString() === "WEBP") return "webp";
  return "";
};

const parseMultipart = (body, boundary) => {
  const marker = Buffer.from(`--${boundary}`);
  const parts = [];
  let cursor = body.indexOf(marker);
  while (cursor !== -1) {
    cursor += marker.length;
    if (body[cursor] === 45 && body[cursor + 1] === 45) break;
    if (body[cursor] === 13 && body[cursor + 1] === 10) cursor += 2;
    const headerEnd = body.indexOf("\r\n\r\n", cursor);
    if (headerEnd === -1) break;
    const header = body.slice(cursor, headerEnd).toString("utf8");
    const dataStart = headerEnd + 4;
    const next = body.indexOf(Buffer.from(`\r\n--${boundary}`), dataStart);
    if (next === -1) break;
    const filename = header.match(/filename="([^"]*)"/)?.[1] || "";
    if (filename) parts.push(body.slice(dataStart, next));
    cursor = body.indexOf(marker, next);
  }
  return parts;
};

const serveFile = (res, filePath) => {
  const relative = path.relative(root, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    send(res, 403, { error: "Forbidden" });
    return;
  }
  if (relative.replaceAll("\\", "/") === "data/admin.json") {
    send(res, 404, { error: "Not found" });
    return;
  }
  fs.readFile(filePath, (error, data) => {
    if (error) {
      send(res, 404, { error: "Not found" });
      return;
    }
    const type = types[path.extname(filePath).toLowerCase()] || "application/octet-stream";
    send(res, 200, data, { "Content-Type": type, "Cache-Control": "no-cache" });
  });
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (!sameOrigin(req) && req.method !== "GET" && req.method !== "HEAD") {
      send(res, 403, { error: "Request blocked" });
      return;
    }

    if (url.pathname === "/api/session" && req.method === "GET") {
      send(res, 200, { authenticated: isAuthed(req), needsSetup: !fs.existsSync(adminPath) });
      return;
    }

    if (url.pathname === "/api/setup" && req.method === "POST") {
      if (fs.existsSync(adminPath)) {
        send(res, 409, { error: "A password is already set" });
        return;
      }
      const { password } = JSON.parse(await readBody(req, 20_000));
      if (!password || String(password).length < 6) {
        send(res, 400, { error: "Use at least 6 characters" });
        return;
      }
      writeJson(adminPath, hashPassword(String(password)));
      setSession(res);
      send(res, 200, { ok: true });
      return;
    }

    if (url.pathname === "/api/login" && req.method === "POST") {
      if (!fs.existsSync(adminPath)) {
        send(res, 409, { error: "Create a password first" });
        return;
      }
      const { password } = JSON.parse(await readBody(req, 20_000));
      if (!passwordOk(String(password || ""), readJson(adminPath))) {
        send(res, 401, { error: "That password is not right" });
        return;
      }
      setSession(res);
      send(res, 200, { ok: true });
      return;
    }

    if (url.pathname === "/api/logout" && req.method === "POST") {
      sessions.delete(cookie(req));
      res.setHeader("Set-Cookie", "ob_admin=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
      send(res, 200, { ok: true });
      return;
    }

    if (url.pathname === "/api/content" && req.method === "GET") {
      send(res, 200, readJson(contentPath));
      return;
    }

    if (url.pathname === "/api/content" && req.method === "PUT") {
      if (!isAuthed(req)) {
        send(res, 401, { error: "Sign in first" });
        return;
      }
      const saved = cleanContent(JSON.parse(await readBody(req, 1_000_000)));
      writeJson(contentPath, saved);
      send(res, 200, saved);
      return;
    }

    if (url.pathname === "/api/upload" && req.method === "POST") {
      if (!isAuthed(req)) {
        send(res, 401, { error: "Sign in first" });
        return;
      }
      const type = req.headers["content-type"] || "";
      const boundary = type.match(/boundary=(?:"([^"]+)"|([^;]+))/);
      if (!boundary) {
        send(res, 400, { error: "Upload a photo" });
        return;
      }
      const body = await readBody(req);
      const file = parseMultipart(body, boundary[1] || boundary[2])[0];
      const kind = file ? imageKind(file) : "";
      if (!kind) {
        send(res, 400, { error: "Use a JPG, PNG, WEBP, or GIF" });
        return;
      }
      const name = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${kind}`;
      fs.writeFileSync(path.join(uploadDir, name), file);
      send(res, 200, { src: `uploads/${name}` });
      return;
    }

    if (url.pathname === "/admin" || url.pathname === "/admin/") {
      serveFile(res, path.join(root, "admin.html"));
      return;
    }

    const requested = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
    const filePath = path.join(root, requested);
    serveFile(res, filePath);
  } catch (error) {
    send(res, error.status || 500, { error: error.status ? error.message : "Something went wrong" });
  }
});

server.listen(port, () => {
  console.log(`OB Photography running at http://localhost:${port}`);
  console.log(`Admin panel at http://localhost:${port}/admin`);
});
