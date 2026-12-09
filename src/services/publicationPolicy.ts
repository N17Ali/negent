import { translationUrl } from './translation';

export function publicationHosts(value: string | undefined): string[] | null {
  if (value === undefined) return null;
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) throw new Error('Invalid full-publication host list');
  return parsed.map((host: unknown) => {
    if (typeof host !== 'string' || !/^[a-z0-9.-]+$/i.test(host)) {
      throw new Error('Invalid full-publication host');
    }
    return translationUrl(`https://${host}/`).hostname;
  });
}

export function publicationHostParameter(value: string | undefined): string | null {
  const hosts = publicationHosts(value);
  return hosts === null ? null : JSON.stringify(hosts);
}

export function canPublishFullTranslation(url: string, hosts: string[] | null): boolean {
  if (hosts === null) return true;
  const source = new URL(url);
  return source.protocol === 'https:' && !source.username && !source.password && !source.port
    && hosts.includes(source.hostname);
}

export function publicationHostFilter(column: 'a.url' | 't.url'): string {
  const rest = `substr(${column}, 9)`;
  const authority = `lower(substr(${rest}, 1, min(instr(${rest} || '/', '/'), instr(${rest} || '?', '?'), instr(${rest} || '#', '#')) - 1))`;
  return `EXISTS (SELECT 1 FROM json_each(COALESCE(?, '["*"]')) AS publication_host
                  WHERE publication_host.value = '*'
                     OR (lower(substr(${column}, 1, 8)) = 'https://' AND (
                        ${authority} = publication_host.value OR (
                          substr(${authority}, 1, length(publication_host.value) + 1) = publication_host.value || ':'
                          AND ltrim(substr(${authority}, length(publication_host.value) + 2), '0') = '443'))))`;
}
