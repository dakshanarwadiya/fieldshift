export interface Note {
  operation_id: string;
  author: string;
  text: string;
  state: 'applied' | 'conflict' | 'kept' | 'accepted';
  created_at: string;
}

export interface Order {
  /** Device-side provenance for snapshots and drafts. */
  office_id?: string | null;
  id: string;
  title: string;
  site: string;
  area: string;
  asset: string;
  priority: 'high' | 'normal' | 'low';
  assignee: string;
  status: 'assigned' | 'completed';
  version: number;
  description: string;
  notes: Note[];
}

export interface Pending {
  operation_id: string;
  order_id: string;
  base_version: number;
  author: string;
  note: string;
  queued_at: string;
  error?: string;
}

export interface SyncState {
  officeId: string | null;
  legacyReview: boolean;
  legacyOfficeId: string | null;
  orders: Order[];
  technicians: string[];
  pending: Pending[];
  connection: 'checking' | 'online' | 'offline' | 'unavailable';
  syncing: boolean;
  ready: boolean;
  error: string | null;
  selectedId: string | null;
}

function read<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const deviceDatabase = 'fieldshift-office';
const idleAfterMs = 60_000;
const activityEvents = ['pointerdown', 'keydown', 'wheel', 'input'] as const;
type Board = { office_id: string; orders: Order[]; technicians: string[] };
const officeIdFormat = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

function validOrder(order: Order): boolean {
  const text = ['id', 'title', 'site', 'area', 'asset', 'assignee', 'description'] as const;
  return !!order && text.every(key => typeof order[key] === 'string') &&
    Number.isSafeInteger(order.version) && order.version >= 1 &&
    ['assigned', 'completed'].includes(order.status) && ['high', 'normal', 'low'].includes(order.priority) &&
    Array.isArray(order.notes) && order.notes.every(n => n && typeof n.operation_id === 'string' &&
      typeof n.author === 'string' && typeof n.text === 'string' && Number.isFinite(Date.parse(n.created_at)) &&
      ['applied', 'conflict', 'kept', 'accepted'].includes(n.state));
}

/** Use the API's Unicode whitespace definition for completion notes. */
export function completionText(text: string): string {
  return text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
}

function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore('orders', { keyPath: 'id' });
      open.result.createObjectStore('settings');
      const outbox = open.result.createObjectStore('outbox', { keyPath: 'operation_id' });
      outbox.createIndex('jobAndAuthor', ['order_id', 'author'], { unique: true });
    };
    open.onsuccess = () => {
      open.result.onversionchange = () => open.result.close();
      resolve(open.result);
    };
    open.onerror = () => reject(open.error);
  });
}

async function transact<T>(
  database: Promise<IDBDatabase>, stores: string[], mode: IDBTransactionMode,
  work: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const db = await database;
  // Saved work and delivery receipts should survive an immediate device restart.
  const tx = db.transaction(stores, mode, {
    durability: mode === 'readwrite' && stores.includes('outbox') ? 'strict' : 'default',
  });
  const finished = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Device storage could not commit this change.'));
  });
  try {
    const [value] = await Promise.all([work(tx), finished]);
    return value;
  } catch (error) {
    try { tx.abort(); } catch { /* Transaction already finished. */ }
    throw error;
  }
}

async function saveOrder(store: IDBObjectStore, incoming: Order): Promise<Order> {
  const cached: Order | undefined = await read(store.get(incoming.id));
  // A delayed GET or duplicate acknowledgement can arrive after a newer edit.
  if (cached && incoming.version <= cached.version) return cached;
  await read(store.put(incoming));
  return incoming;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

class TransportError extends Error {}
class InvalidResponse extends Error {}

async function api<T>(path: string, body?: unknown, office?: string): Promise<T> {
  const headers = new Headers();
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  if (office) headers.set('X-Fieldshift-Office', office);
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
    signal: AbortSignal.timeout(10000),
  }).catch(() => { throw new TransportError(); });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new HttpError(response.status, typeof payload?.detail === 'string'
      ? payload.detail : `The server could not accept this request (HTTP ${response.status}).`);
  }
  return response.json().catch(error => {
    if (error instanceof SyntaxError) throw new InvalidResponse();
    throw new TransportError();
  }) as Promise<T>;
}

export class FieldStore {
  private registry!: Promise<IDBDatabase>;
  private database!: Promise<IDBDatabase>;
  private readonly offices = new Map<string, Promise<IDBDatabase>>();
  private office: string | null = null;
  private lastOffice: string | null = null;
  private approvedOffice: string | null = null;
  private officeNotice: string | null = null;
  private channel?: BroadcastChannel;
  private timer?: number;
  private activeUntil = Date.now() + idleAfterMs;
  private firstBoard = true;
  private active: Promise<void> | null = null;
  private again = false;
  private forceRetry = false;
  private stopped = false;
  private retryDelay = 2000;
  private state: SyncState = {
    officeId: null, legacyOfficeId: null, legacyReview: false,
    orders: [], technicians: [], pending: [], connection: 'checking',
    syncing: false, ready: false, error: null, selectedId: null,
  };

  constructor(private readonly onChange: (state: SyncState) => void) {}

  private update(patch: Partial<SyncState>): void {
    if (this.stopped) return;
    this.state = { ...this.state, ...patch };
    this.onChange(this.state);
  }

  private async refreshDevice(): Promise<void> {
    const database = this.database;
    const office = this.office;
    const snapshot = await transact(database, ['orders', 'outbox', 'settings'], 'readonly', async tx => {
      const settings = tx.objectStore('settings');
      const [orders, pending, technicians, selection] = await Promise.all([
        read<Order[]>(tx.objectStore('orders').getAll()),
        read<Pending[]>(tx.objectStore('outbox').getAll()),
        read<string[] | undefined>(settings.get('technicians')),
        read<string | undefined>(settings.get('selected')),
      ]);
      pending.sort((a, b) => a.queued_at.localeCompare(b.queued_at));
      return { orders: orders.map(o => ({ ...o, office_id: office })), pending,
        technicians: technicians ?? [], selectedId: selection ?? null };
    });
    if (database === this.database && office === this.office) {
      const selectedId = this.state.officeId === office ? this.state.selectedId ?? snapshot.selectedId : snapshot.selectedId;
      this.update({ ...snapshot, selectedId, officeId: office, ready: true });
    }
  }

  private useDatabase(id: string, original: string): void {
    this.office = id;
    if (id === original) this.database = this.registry;
    else {
      if (!this.offices.has(id)) this.offices.set(id, openDatabase(deviceDatabase + '.' + id));
      this.database = this.offices.get(id)!;
    }
  }

  private async switchOffice(board: Board): Promise<boolean> {
    const id = board.office_id;
    if (id === this.office) return true;
    const legacy = await transact(this.registry, ['settings', 'orders', 'outbox'], 'readwrite', async tx => {
      const settings = tx.objectStore('settings');
      let first: string | undefined = await read(settings.get('original-office'));
      if (!first) {
        const pending: Pending[] = await read(tx.objectStore('outbox').getAll());
        if (pending.length && this.approvedOffice !== id) return null;
        // Bind and install the first verified board atomically. Keep cached
        // details for missing orders with unsent notes so they stay readable.
        const orders = tx.objectStore('orders');
        const keep = new Set([...pending.map(p => p.order_id), ...board.orders.map(o => o.id)]);
        const keys = await read(orders.getAllKeys());
        await Promise.all(keys.filter(k => !keep.has(String(k))).map(k => read(orders.delete(k))));
        await Promise.all(board.orders.map(order => read(orders.put(order))));
        await read(settings.put(board.technicians, 'technicians'));
        await read(settings.put(id, 'original-office'));
        await read(settings.put(id, 'last-office'));
        first = id;
      }
      return first;
    });
    if (!legacy) {
      this.update({ legacyReview: true, legacyOfficeId: id });
      return false;
    }
    const previous = this.office;
    const pending = previous && await transact(this.database, ['outbox'], 'readonly', tx => read(tx.objectStore('outbox').count()));
    this.officeNotice = pending ? 'This is a different office. Saved work for the previous office stays on this device until you reconnect to it.' : null;
    this.useDatabase(id, legacy);
    this.update({ legacyReview: false, legacyOfficeId: null });
    return true;
  }

  async adoptLegacyQueue(): Promise<void> {
    this.approvedOffice = this.state.legacyOfficeId;
    try { if (this.approvedOffice) await this.sync(); }
    finally { this.approvedOffice = null; }
  }

  private readonly reconnect = () => { void this.synchronize(false); };
  private hasDeliveries(): boolean {
    return !this.state.legacyReview && this.state.pending.some(entry => !entry.error);
  }

  private shouldPoll(): boolean {
    return navigator.onLine && (this.hasDeliveries() || (!document.hidden && Date.now() < this.activeUntil));
  }

  private readonly poll = () => {
    this.timer = undefined;
    if (this.shouldPoll()) this.reconnect();
  };
  private readonly activity = () => {
    if (document.hidden) return;
    const wasIdle = Date.now() >= this.activeUntil;
    this.activeUntil = Date.now() + idleAfterMs;
    if (wasIdle && !this.active) this.reconnect();
  };
  private readonly wake = () => {
    if (!document.hidden) this.activeUntil = Date.now() + idleAfterMs;
    if (this.shouldPoll() && !this.active) this.reconnect();
  };
  private readonly visible = () => { if (!document.hidden) this.wake(); };
  private readonly disconnected = () => { this.update({ connection: 'offline' }); };
  private readonly storageError = () => {
    this.update({ error: 'Device storage is unavailable. Check browser storage permissions or free space.' });
  };

  async start(): Promise<void> {
    this.registry = openDatabase(deviceDatabase);
    this.database = this.registry;
    try {
      const [last, original] = await transact(this.registry, ['settings'], 'readonly', tx => {
        const settings = tx.objectStore('settings');
        return Promise.all([read(settings.get('last-office')), read(settings.get('original-office'))]);
      });
      if (last && original) { this.lastOffice = last; this.useDatabase(last, original); }
      await this.refreshDevice();
    }
    catch { this.storageError(); return; }
    if (this.stopped) return;
    if ('BroadcastChannel' in window) {
      this.channel = new BroadcastChannel('fieldshift-changes');
      this.channel.onmessage = () => {
        void this.refreshDevice().then(() => {
          if (!this.active && this.timer === undefined && navigator.onLine && this.hasDeliveries()) this.reconnect();
        }).catch(this.storageError);
      };
    }
    window.addEventListener('online', this.wake);
    window.addEventListener('offline', this.disconnected);
    window.addEventListener('focus', this.wake);
    for (const event of activityEvents) document.addEventListener(event, this.activity, { passive: true });
    document.addEventListener('visibilitychange', this.visible);
    await this.synchronize(false);
  }

  dispose(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    window.removeEventListener('online', this.wake);
    window.removeEventListener('offline', this.disconnected);
    window.removeEventListener('focus', this.wake);
    for (const event of activityEvents) document.removeEventListener(event, this.activity);
    document.removeEventListener('visibilitychange', this.visible);
    this.channel?.close();
    for (const connection of [this.registry, ...this.offices.values()]) {
      if (connection) void connection.then(db => db.close(), () => {});
    }
  }

  async select(id: string): Promise<void> {
    const database = this.database;
    await transact(database, ['settings'], 'readwrite',
      async tx => { await read(tx.objectStore('settings').put(id, 'selected')); });
    if (database === this.database) this.update({ selectedId: id });
  }

  async complete(order: Order, author: string, text: string): Promise<string> {
    const office = this.office;
    if (order.office_id !== office || this.state.legacyReview) throw new Error('Open this work order in its original office before saving.');
    const note = completionText(text);
    if (!note || Array.from(note).length > 2000) throw new Error('Enter a completion note of 1–2,000 characters.');
    if (note.includes('\0')) throw new Error('Remove the null character from the completion note.');
    const operation: Pending = {
      operation_id: crypto.randomUUID(), order_id: order.id, base_version: order.version,
      author, note, queued_at: new Date().toISOString(),
    };
    const id = await transact(this.database, ['outbox', 'settings'], 'readwrite', async tx => {
      // Another tab may have claimed a pre-upgrade queue since this tab opened.
      if (!office && await read(tx.objectStore('settings').get('original-office'))) {
        throw new Error('The office changed. Sync and open the work order again.');
      }
      const outbox = tx.objectStore('outbox');
      const previous: Pending | undefined = await read(outbox.index('jobAndAuthor').get([order.id, author]));
      if (previous) {
        if (previous.note === note && previous.base_version === order.version) return previous.operation_id;
        throw new Error('A completion for this work order is already saved on this device.');
      }
      await read(outbox.add(operation));
      return operation.operation_id;
    });
    // The note is already durable. A failed view refresh must not invite
    // another submission from the same draft or suppress its delivery.
    await this.changed().catch(this.storageError);
    this.reconnect();
    return id;
  }

  private async changed(): Promise<void> {
    if (!this.stopped) this.channel?.postMessage('changed');
    await this.refreshDevice();
  }

  private async send(entry: Pending, office: string): Promise<void> {
    const { operation_id, base_version, author, note } = entry;
    const receipt = await api<{ order: Order; outcome: 'applied' | 'conflict' }>(
      `/api/orders/${encodeURIComponent(entry.order_id)}/completion`, { operation_id, base_version, author, note }, office,
    );
    const hasNote = (order: Order) => order.notes.some(n => n.operation_id === operation_id && n.text === note &&
      n.author === author && (receipt.outcome === 'applied') === (n.state === 'applied'));
    if (!receipt || !validOrder(receipt.order) || !['applied', 'conflict'].includes(receipt.outcome) ||
      receipt.order.id !== entry.order_id || !hasNote(receipt.order)) {
      throw new InvalidResponse();
    }
    // A crash before this commits leaves the same UUID in the outbox for replay.
    await transact(this.database, ['orders', 'outbox'], 'readwrite', async tx => {
      const latest = await saveOrder(tx.objectStore('orders'), receipt.order);
      if (!hasNote(latest)) throw new InvalidResponse();
      await read(tx.objectStore('outbox').delete(operation_id));
    });
    await this.changed();
  }

  private async exchange(force: boolean): Promise<boolean> {
    const loadBoard = () => api<Board>('/api/orders');
    // Serialize the first HTTPS response so new tabs share the visitor cookie.
    const board = this.firstBoard && location.protocol === 'https:' && navigator.locks
      ? await navigator.locks.request('fieldshift-first-board', loadBoard)
      : await loadBoard();
    this.firstBoard = false;
    if (!board || !officeIdFormat.test(board.office_id) || !Array.isArray(board.orders) || !board.orders.every(validOrder) ||
        !Array.isArray(board.technicians) || !board.technicians.every(name => typeof name === 'string')) throw new InvalidResponse();
    if (!await this.switchOffice(board)) return false;
    await transact(this.database, ['orders', 'settings'], 'readwrite', async tx => {
      const orders = tx.objectStore('orders');
      await Promise.all(board.orders.map(order => saveOrder(orders, order)));
      await read(tx.objectStore('settings').put(board.technicians, 'technicians'));
    });
    if (this.lastOffice !== board.office_id) {
      // An offline restart should open only an office whose snapshot is committed.
      await transact(this.registry, ['settings'], 'readwrite', tx =>
        read(tx.objectStore('settings').put(board.office_id, 'last-office')));
      this.lastOffice = board.office_id;
    }
    await this.refreshDevice();
    let delayed = false;
    const entries = await transact(this.database, ['outbox'], 'readonly',
      tx => read<Pending[]>(tx.objectStore('outbox').getAll()));
    entries.sort((a, b) => a.queued_at.localeCompare(b.queued_at));
    for (const entry of entries) {
      if (entry.error && !force) continue;
      try { await this.send(entry, board.office_id); }
      catch (error) {
        if (error instanceof TransportError || error instanceof InvalidResponse ||
            error instanceof HttpError && (error.status >= 500 || [408, 412, 425, 429].includes(error.status))) {
          delayed = true;
          // A new office or a disconnected device cannot accept further entries.
          if (!navigator.onLine || (error instanceof HttpError && error.status === 412)) break;
          continue;
        }
        if (!(error instanceof HttpError)) throw error;
        await transact(this.database, ['outbox'], 'readwrite', async tx => {
          const outbox = tx.objectStore('outbox');
          // Another open tab may have completed this operation in the meantime.
          if (await read(outbox.getKey(entry.operation_id))) await read(outbox.put({ ...entry, error: error.message }));
        });
        await this.changed();
      }
    }
    return delayed;
  }

  sync(): Promise<void> { return this.synchronize(true); }

  private synchronize(force: boolean): Promise<void> {
    this.forceRetry ||= force;
    if (this.stopped || !this.state.ready) return Promise.resolve();
    if (this.active) { this.again = true; return this.active; }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.active = this.run().finally(() => {
      this.active = null;
      if (!this.stopped) {
        this.update({ syncing: false });
        if (this.shouldPoll()) this.timer = window.setTimeout(this.poll, this.retryDelay);
      }
    });
    return this.active;
  }

  private async run(): Promise<void> {
    this.update({ syncing: true });
    do {
      this.again = false;
      const force = this.forceRetry;
      this.forceRetry = false;
      if (!navigator.onLine) {
        this.update({ connection: 'offline', error: null });
        this.retryDelay = 15000;
        return;
      }
      try {
        const delayed = await this.exchange(force);
        this.retryDelay = delayed ? Math.min(this.retryDelay, 5000) : 15000;
        this.update({ connection: navigator.onLine ? 'online' : 'offline',
          error: delayed ? 'Some saved notes are waiting for confirmation. They will retry automatically.' : this.officeNotice });
      } catch (error) {
        if (error instanceof TransportError || !navigator.onLine) {
          this.update({ connection: 'offline', error: 'The office could not be reached. Saved work will retry automatically.' });
        } else if (error instanceof HttpError || error instanceof InvalidResponse) {
          this.update({ connection: 'unavailable', error: 'The office could not return its work orders. Saved work will retry automatically.' });
        } else this.storageError();
        this.retryDelay = Math.min(this.retryDelay * 2, 30000);
        return;
      }
    } while (this.again && !this.stopped);
  }

  async assign(order: Order, assignee: string): Promise<void> {
    await this.edit(order, 'assign', { assignee, base_version: order.version });
  }

  async resolve(order: Order, operationId: string, decision: 'keep' | 'accept'): Promise<void> {
    await this.edit(order, 'resolve', { operation_id: operationId, decision, base_version: order.version });
  }

  private async edit(order: Order, action: 'assign' | 'resolve', payload: object): Promise<void> {
    if (!navigator.onLine) throw new Error('Reconnect before changing the dispatch board.');
    const database = this.database;
    const office = this.office;
    if (!office || order.office_id !== office || this.state.legacyReview) throw new Error('Open this work order in its original office before editing.');
    let updated: Order;
    try { updated = await api<Order>(`/api/orders/${encodeURIComponent(order.id)}/${action}`, payload, office); }
    catch (error) {
      this.reconnect();
      if (error instanceof HttpError) throw error;
      throw new Error('The update could not be confirmed. Reconnect and check the latest order.');
    }
    if (!validOrder(updated) || updated.id !== order.id) {
      this.reconnect();
      throw new Error('The update could not be confirmed. Check the latest order before trying again.');
    }
    await transact(database, ['orders'], 'readwrite', tx => saveOrder(tx.objectStore('orders'), updated));
    await this.changed();
  }
}
