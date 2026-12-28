// Grocy's REST API, as one signed-in person. Grocy (ReverseProxyAuthMiddleware)
// takes the username from X-Auth-Request-Email, on its API too, so there is no
// API key: this server may name anyone, and names only whom auth.ts verified.

/** Something the caller can fix; its message is the tool's answer. */
export class RuleError extends Error {}

const TIMEOUT_MS = 30_000;

/** Text as Grocy may safely store it: no tag, and no entity that could turn into one. */
export const plain = (text: string) => text.replaceAll('<', '‹').replaceAll('>', '›').replace(/&(?=#|amp|lt|gt)/gi, '& ');

/** Plain text as the HTML Grocy keeps for recipes, and back. */
export const toHtml = (text: string) => plain(text).split(/\n{2,}/).map((p) => `<p>${p.replaceAll('\n', '<br>')}</p>`).join('');
export const fromHtml = (html: string) =>
  html
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<br\s*\/?>|<\/(div|li|h\d|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]*>/g, '')
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

export type Row = Record<string, any>;

export class Grocy {
  private base: string;
  private email: string;

  constructor(base: string, email: string) {
    this.base = base;
    this.email = email;
  }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const response = await fetch(`${this.base}/api${path}`, {
      method,
      headers: { 'x-auth-request-email': this.email, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    if (response.status === 400 || response.status === 404) {
      let message = '';
      try {
        message = JSON.parse(text).error_message ?? '';
      } catch {}
      // Grocy's own words, unless they are a database error.
      if (message && !message.includes('SQLSTATE')) throw new RuleError(`Grocy: ${message}`);
    }
    if (!response.ok) throw new Error(`Grocy ${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }

  get(path: string) {
    return this.call('GET', path);
  }
  post(path: string, body: unknown = {}) {
    return this.call('POST', path, body);
  }
  put(path: string, body: unknown) {
    return this.call('PUT', path, body);
  }
  delete(path: string) {
    return this.call('DELETE', path);
  }

  /** Rows of an entity. `where` is Grocy's filter syntax, such as "undone=0". */
  list(entity: string, ...where: string[]): Promise<Row[]> {
    return this.get(`/objects/${entity}${where.length ? `?${where.map((w) => `query[]=${encodeURIComponent(w)}`).join('&')}` : ''}`);
  }
  async create(entity: string, row: Row): Promise<number> {
    return Number((await this.post(`/objects/${entity}`, row)).created_object_id);
  }
}
