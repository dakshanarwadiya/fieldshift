export interface Draft { version: number; text: string }

export function draftPrefix(office: string, author: string) {
  return 'fieldshift/drafts/' + encodeURIComponent(office) + '/' + encodeURIComponent(author) + '/';
}

export function readDrafts(prefix: string): Record<string, Draft> {
  const drafts: Record<string, Draft> = {};
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key?.startsWith(prefix)) continue;
    const raw = localStorage.getItem(key);
    if (!raw) continue;
    try {
      const value = JSON.parse(raw);
      if (value && typeof value.text === 'string' && Number.isSafeInteger(value.version) && value.version > 0) {
        drafts[key.slice(prefix.length)] = value;
      }
    } catch { /* A damaged draft must not prevent opening the remaining orders. */ }
  }
  return drafts;
}

export function writeDraft(prefix: string, id: string, draft: Draft | null) {
  if (draft) localStorage.setItem(prefix + id, JSON.stringify(draft));
  else localStorage.removeItem(prefix + id);
}
