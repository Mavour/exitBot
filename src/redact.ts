export function redactSecrets(message: string): string {
  // RPC providers put credentials in query strings, path segments and sometimes userinfo.
  let safe = message.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, "[redacted URL]");
  for (const [name, value] of Object.entries(process.env)) {
    if (!value) continue;
    if (/(?:API[_-]?KEY|BOT_TOKEN)$/i.test(name)) safe = safe.split(value).join("[redacted]");
    if (!/^RPC_URL(?:_FALLBACK_\d+)?$/i.test(name)) continue;
    let url: URL;
    try { url = new URL(value); } catch { continue; }
    const pathKey = url.pathname.match(/\/(?:v\d+|api[-_]?key)\/([^/]+)\/?$/i)?.[1];
    const credentials = [url.password, pathKey, ...Array.from(url.searchParams)
      .filter(([key]) => /key|token|secret/i.test(key)).map(([, secret]) => secret)];
    for (const secret of credentials) {
      if (secret) safe = safe.split(secret).join("[redacted]");
    }
  }
  return safe.replace(/(\b(?:x[-_])?api[-_ ]?key\b["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi, "$1[redacted]");
}
