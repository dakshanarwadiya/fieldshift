import { ChangeDetectionStrategy, Component, ElementRef, input, output, signal, viewChild } from '@angular/core';

type WorkRequest = {
  request_id: string; title: string; site: string; area: string; asset: string;
  description: string; priority: string; assignee: string;
};

@Component({
  selector: 'fieldshift-intake',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './intake.html',
  styleUrl: './intake.css',
})
export class WorkOrderIntake {
  readonly technicians = input.required<string[]>();
  readonly officeId = input.required<string | null>();
  readonly online = input.required<boolean>();
  readonly created = output<string>();
  readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  readonly form = viewChild.required<ElementRef<HTMLFormElement>>('form');
  readonly pending = signal<WorkRequest | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly storageBlocked = signal(false);
  readonly openedOffice = signal<string | null>(null);
  private readonly fields = ['title', 'site', 'area', 'asset', 'description', 'priority', 'assignee'] as const;

  cancel(event: Event): void {
    if (this.busy()) event.preventDefault();
  }

  open(): void {
    const office = this.officeId();
    if (!office) return;
    const form = this.form().nativeElement;
    if (office !== this.openedOffice()) form.reset();
    this.openedOffice.set(office);
    this.error.set('');
    this.storageBlocked.set(false);
    this.dialog().nativeElement.showModal();
    try {
      // Each submission owns its record, including requests from another tab.
      const prefix = 'fieldshift-intake:' + office + ':';
      const key = Object.keys(localStorage).find(key => key.startsWith(prefix));
      const saved = key ? localStorage.getItem(key) : null;
      const request: WorkRequest | null = saved ? JSON.parse(saved) : null;
      this.pending.set(request);
      if (request) {
        for (const name of this.fields) (form.elements.namedItem(name) as HTMLInputElement).value = request[name];
      }
    } catch {
      this.storageBlocked.set(true);
      this.error.set('This browser could not read its saved request. Reopen the form with browser storage enabled.');
    }
  }

  async submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const office = this.openedOffice();
    if (this.busy() || this.storageBlocked() || !this.online() || !office || this.officeId() !== office) return;
    const form = this.form().nativeElement;
    let request = this.pending();
    if (!request) {
      const values = new FormData(form);
      const fields = {} as Omit<WorkRequest, 'request_id'>;
      for (const name of this.fields) {
        fields[name] = String(values.get(name) ?? '').trim();
        if (!fields[name]) {
          this.error.set('Enter a value for ' + name + '.');
          (form.elements.namedItem(name) as HTMLElement).focus();
          return;
        }
        const limit = name === 'description' ? 500 : 100;
        if (Array.from(fields[name]).length > limit) {
          this.error.set((name === 'description' ? 'Job brief' : name[0].toUpperCase() + name.slice(1)) +
            ' can have up to ' + limit + ' characters.');
          (form.elements.namedItem(name) as HTMLElement).focus();
          return;
        }
      }
      request = { ...fields, request_id: crypto.randomUUID() };
    }
    const key = 'fieldshift-intake:' + office + ':' + request.request_id;
    this.error.set('');
    this.busy.set(true);
    try {
      localStorage.setItem(key, JSON.stringify(request));
    } catch {
      this.error.set('Enable browser storage to create a ticket and safely retry it if the connection drops.');
      this.busy.set(false);
      return;
    }
    this.pending.set(request);
    try {
      const response = await fetch('/api/orders', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fieldshift-Office': office },
        body: JSON.stringify(request), signal: AbortSignal.timeout(12000),
      });
      if ([409, 413, 422].includes(response.status)) {
        const problem = await response.json().catch(() => null);
        localStorage.removeItem(key);
        this.pending.set(null);
        this.error.set(typeof problem?.detail === 'string' ? problem.detail :
          'Check the lengths and values of the work order fields, then submit again.');
        return;
      }
      if (response.status === 503) {
        const problem = await response.json().catch(() => null);
        this.error.set(typeof problem?.detail === 'string' ? problem.detail :
          'The office is temporarily unavailable. Retry this request when it is back online.');
        return;
      }
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (typeof result.id !== 'string' || !/^WO-\d+$/.test(result.id)) throw new Error();
      localStorage.removeItem(key);
      this.pending.set(null);
      form.reset();
      this.dialog().nativeElement.close();
      if (this.officeId() === office) this.created.emit(result.id);
    } catch {
      this.error.set('No confirmation received. Retry this request when connected to the same office.');
    } finally {
      this.busy.set(false);
    }
  }
}
