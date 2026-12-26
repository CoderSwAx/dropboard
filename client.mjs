export function connect(token, owner, url = process.env.DROPBOARD_URL || "http://127.0.0.1:8787") {
  if (!token) throw Error("Set DROPBOARD_TOKEN for agents or DROPBOARD_CODE for clipboard sync.");
  const origin = new URL(url);
  if (
    origin.protocol !== "https:" &&
    !(
      origin.protocol === "http:" &&
      (["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) ||
        process.env.DROPBOARD_TRUST_LAN === "1")
    )
  )
    throw Error("Use HTTPS or explicitly set DROPBOARD_TRUST_LAN=1 on a trusted network.");
  async function request(path, init = {}) {
    const res = await fetch(origin.origin + path, {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      ...init,
      headers: {
        Authorization: "Bearer " + token,
        ...(owner ? { "X-Owner": owner } : {}),
        ...init.headers,
      },
    });
    if (!res.ok) {
      const o = await res.json().catch(() => ({ error: "HTTP " + res.status }));
      throw Object.assign(Error(o.error), { status: res.status, details: o });
    }
    return res;
  }
  return {
    request,
    json: async (path, input, method = "POST") =>
      (
        await request(
          path,
          input === undefined
            ? {}
            : { method, body: JSON.stringify(input), headers: { "content-type": "application/json" } },
        )
      ).json(),
  };
}
