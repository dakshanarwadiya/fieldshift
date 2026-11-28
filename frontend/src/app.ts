import { ChangeDetectionStrategy, Component, computed, inject, OnDestroy, OnInit, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { SwUpdate } from '@angular/service-worker';
import { completionText, FieldStore, type Order, type Pending, type SyncState } from './offline';
import { draftPrefix, readDrafts, writeDraft, type Draft } from './drafts';
import { WorkOrderIntake } from './intake';

type View = 'technician' | 'dispatcher';
type Filter = 'all' | 'assigned' | 'queued' | 'review' | 'completed';

const initial: SyncState = {
  orders: [], technicians: [], pending: [], connection: 'checking', syncing: false,
  ready: false, error: null, selectedId: null, officeId: null, legacyReview: false, legacyOfficeId: null
};
const stateLabels = {
  assigned: 'Assigned', queued: 'Waiting to sync', review: 'Needs review', completed: 'Completed'
};
const noteLabels = {
  applied: 'Completion recorded', conflict: 'Needs dispatcher review',
  kept: 'Assignment kept', accepted: 'Completion accepted'
};

@Component({
  selector: 'fieldshift-app',
  standalone: true,
  imports: [DatePipe, WorkOrderIntake],
  templateUrl: './app.html',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class App implements OnInit, OnDestroy {
  readonly hostedDemo = location.hostname.endsWith('.vercel.app');
  readonly technician = signal('Mira Shah');
  readonly view = signal<View>('technician');
  readonly data = signal<SyncState>(initial);
  readonly filter = signal<Filter>('all');
  readonly query = signal('');
  readonly message = signal('');
  readonly actionError = signal('');
  readonly busy = signal(false);
  readonly shellReady = signal(false);
  readonly drafts = signal<Record<string, Draft>>({});
  readonly draftStorageError = signal(false);
  readonly assignment = signal<{ id: string; version: number; name: string } | null>(null);
  readonly store = new FieldStore(state => {
    const previous = this.data().officeId;
    this.data.set(state);
    if (state.technicians.length && !state.technicians.includes(this.technician())) {
      this.changeTechnician(state.technicians[0]);
    }
    if (previous !== state.officeId) {
      if (previous) this.resetFilters();
      this.restoreDrafts();
    }
  });
  private readonly sw = inject(SwUpdate);
  readonly offlineSupported = this.sw.isEnabled;
  private chosenId = signal<string | null>(null);

  readonly scoped = computed(() => {
    const data = this.data();
    if (this.view() === 'dispatcher') return data.orders;
    return data.orders.filter(order => order.assignee === this.technician() ||
      order.notes.some(note => note.author === this.technician()) ||
      data.pending.some(note => note.order_id === order.id && note.author === this.technician()) ||
      !!this.drafts()[order.id]?.text);
  });
  readonly filters = computed(() => {
    const orders = this.scoped();
    const count = (key: Filter) => key === 'all' ? orders.length : orders.filter(o => this.stage(o) === key).length;
    return ([
      ['all', 'All orders'], ['assigned', 'Assigned'], ['queued', 'Waiting to sync'],
      ['review', 'Needs review'], ['completed', 'Completed']
    ] as const).map(([key, label]) => ({ key, label, count: count(key) }));
  });
  readonly visible = computed(() => {
    const query = this.query().trim().toLowerCase();
    return this.scoped().filter(order => (this.filter() === 'all' || this.stage(order) === this.filter()) &&
      [order.id, order.title, order.site, order.asset, order.area, order.assignee]
        .some(value => value.toLowerCase().includes(query)));
  });
  readonly selected = computed(() => {
    const orders = this.visible();
    const id = this.chosenId() ?? this.data().selectedId;
    return orders.find(order => order.id === id) ?? orders[0] ?? null;
  });
  readonly connection = computed(() => {
    const state = this.data();
    if (state.connection === 'offline') return 'Offline';
    if (state.connection === 'unavailable') return 'Service unavailable';
    if (state.connection === 'checking') return 'Connecting';
    return state.syncing ? 'Syncing' : 'Online';
  });
  readonly noteLabels = noteLabels;
  readonly noteLength = computed(() => {
    const order = this.selected();
    return order ? Array.from(completionText(this.draftText(order))).length : 0;
  });

  async ngOnInit() {
    try {
      const saved = sessionStorage.getItem('fieldshift-technician');
      if (saved) this.technician.set(saved);
    } catch { /* The current tab can still use the default technician. */ }
    window.addEventListener('storage', this.storageChanged);
    if (this.sw.isEnabled) {
      // A previously installed worker can serve this page without a network check.
      this.shellReady.set(!!navigator.serviceWorker.controller);
      // The check completes after the Angular worker has initialized its app version.
      void this.sw.checkForUpdate().then(() => this.shellReady.set(true)).catch(() => {});
    }
    try {
      await this.store.start();
    } catch (error) {
      this.actionError.set(this.errorText(error));
    }
  }

  ngOnDestroy() {
    window.removeEventListener('storage', this.storageChanged);
    this.store.dispose();
  }

  private resetFilters() {
    this.filter.set('all');
    this.query.set('');
    this.chosenId.set(null);
    this.assignment.set(null);
    this.clearFeedback();
  }

  changeTechnician(name: string) {
    if (this.technician() === name || !this.data().technicians.includes(name)) return;
    this.technician.set(name);
    try { sessionStorage.setItem('fieldshift-technician', name); } catch { /* Optional view preference. */ }
    this.resetFilters();
    this.restoreDrafts();
  }

  private readonly storageChanged = (event: StorageEvent) => {
    const office = this.data().officeId;
    if (office && (!event.key || event.key.startsWith(draftPrefix(office, this.technician())))) this.restoreDrafts();
  };

  private restoreDrafts() {
    const office = this.data().officeId;
    try {
      this.drafts.set(office ? readDrafts(draftPrefix(office, this.technician())) : {});
      this.draftStorageError.set(false);
    } catch {
      this.drafts.set({});
      this.draftStorageError.set(true);
    }
  }

  changeView(view: View) {
    if (this.view() === view) return;
    this.view.set(view);
    this.resetFilters();
    if (navigator.onLine) void this.refresh();
  }

  async choose(order: Order) {
    this.chosenId.set(order.id);
    this.clearFeedback();
    try { await this.store.select(order.id); }
    catch (error) { this.actionError.set(this.errorText(error)); }
    if (window.matchMedia('(max-width: 740px)').matches) {
      document.getElementById('work-order')?.focus({ preventScroll: true });
      document.getElementById('work-order')?.scrollIntoView({ block: 'start' });
    }
  }

  stage(order: Order): Exclude<Filter, 'all'> {
    if (this.pending(order).length) return 'queued';
    if (order.notes.some(note => note.state === 'conflict')) return 'review';
    return order.status;
  }
  stageLabel(order: Order) { return stateLabels[this.stage(order)]; }
  notes(order: Order) {
    return this.view() === 'dispatcher' ? order.notes : order.notes.filter(n => n.author === this.technician());
  }
  pending(order: Order): Pending[] {
    return this.data().pending.filter(p => p.order_id === order.id &&
      (this.view() === 'dispatcher' || p.author === this.technician()) &&
      !order.notes.some(n => n.operation_id === p.operation_id && n.author === p.author && n.text === p.note));
  }
  canComplete(order: Order) {
    return !!this.data().officeId && !this.data().legacyReview && !this.pending(order).length &&
      !order.notes.some(n => n.state === 'conflict') &&
      ((order.status === 'assigned' && order.assignee === this.technician()) || !!this.drafts()[order.id]?.text);
  }
  draftText(order: Order) { return this.drafts()[order.id]?.text ?? ''; }
  editNote(order: Order, text: string) {
    const office = this.data().officeId;
    if (!office) return;
    const drafts = { ...this.drafts() };
    const draft = { version: drafts[order.id]?.version ?? order.version, text };
    if (text) drafts[order.id] = draft;
    else delete drafts[order.id];
    this.drafts.set(drafts);
    try {
      writeDraft(draftPrefix(office, this.technician()), order.id, text ? draft : null);
      this.draftStorageError.set(false);
    } catch {
      this.draftStorageError.set(true);
    }
  }
  assigneeChoice(order: Order) {
    const choice = this.assignment();
    return choice?.id === order.id && choice.version === order.version ? choice.name : order.assignee;
  }
  setAssignment(order: Order, name: string) {
    this.assignment.set({ id: order.id, version: order.version, name });
  }

  async saveCompletion(order: Order) {
    const draft = this.drafts()[order.id];
    const author = this.technician();
    const office = this.data().officeId;
    if (!office || this.data().legacyReview || !draft || this.noteLength() < 1 || this.noteLength() > 2000 || this.busy()) return;
    await this.perform(async () => {
      await this.store.complete({ ...order, version: draft.version }, author, draft.text);
      const prefix = draftPrefix(office, author);
      try {
        const stored = readDrafts(prefix)[order.id];
        if (stored?.version === draft.version && stored.text === draft.text) writeDraft(prefix, order.id, null);
      } catch { /* The completion is already in the durable outbox. */ }
      if (office === this.data().officeId && author === this.technician()) {
        const drafts = { ...this.drafts() };
        if (drafts[order.id]?.version === draft.version && drafts[order.id].text === draft.text) {
          delete drafts[order.id];
          this.drafts.set(drafts);
        }
      }
      this.message.set('Completion saved on this device.');
    });
  }
  async reassign(order: Order) {
    const assignee = this.assigneeChoice(order);
    if (!assignee || assignee === order.assignee || this.busy()) return;
    await this.perform(async () => {
      await this.store.assign(order, assignee);
      this.assignment.set(null);
      this.message.set('Work order reassigned to ' + assignee + '.');
    });
  }
  async resolve(order: Order, operationId: string, decision: 'keep' | 'accept') {
    await this.perform(async () => {
      await this.store.resolve(order, operationId, decision);
      const kept = order.status === 'completed' ? 'Order kept completed.' : 'Current assignment kept.';
      this.message.set((decision === 'keep' ? kept : 'Completion accepted.') + ' The technician’s note is retained.');
    });
  }
  async refresh() {
    try { await this.store.sync(); }
    catch (error) { this.actionError.set(this.errorText(error)); }
  }
  async openCreated(id: string) {
    this.resetFilters();
    this.chosenId.set(id);
    await this.refresh();
    const created = this.data().orders.find(order => order.id === id);
    if (created) {
      await this.choose(created);
      this.message.set('Work order ' + id + ' created.');
    }
  }
  async adoptLegacy() {
    await this.perform(() => this.store.adoptLegacyQueue());
  }
  private async perform(action: () => Promise<void>) {
    if (this.busy()) return;
    this.busy.set(true);
    this.clearFeedback();
    try { await action(); }
    catch (error) { this.actionError.set(this.errorText(error)); }
    finally { this.busy.set(false); }
  }
  private errorText(error: unknown) {
    return error instanceof Error ? error.message : 'The action could not be completed. Please try again.';
  }
  private clearFeedback() { this.message.set(''); this.actionError.set(''); }
}
