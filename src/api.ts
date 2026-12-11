export class RingsError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "RingsError";
  }
}

const json = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

/** The Rings API, holding the session cookie the way a browser would. */
export class Api {
  private cookie = "";

  constructor(readonly base: string) {}

  get host() {
    return new URL(this.base).host;
  }

  get<T>(path: string, headers?: Record<string, string>): Promise<T> {
    return this.call<T>("GET", path, undefined, headers);
  }

  post<T>(path: string, body: unknown = {}): Promise<T> {
    return this.call<T>("POST", path, body);
  }

  delete<T>(path: string): Promise<T> {
    return this.call<T>("DELETE", path);
  }

  private async call<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    const res = await fetch(this.base + path, {
      method,
      headers: { "content-type": "application/json", ...(this.cookie && { cookie: this.cookie }), ...headers },
      body: body === undefined ? undefined : json(body),
    });
    const cookie = res.headers.get("set-cookie");
    if (cookie) this.cookie = cookie.split(";")[0]!;
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new RingsError(data.error ?? `Rings answered ${res.status}`, res.status, data);
    return data as T;
  }
}
