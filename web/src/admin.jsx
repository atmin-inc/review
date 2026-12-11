import { Fragment, useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { api } from './api.js';
import { useResource } from './use-resource.js';
import { Badge } from './ui/badge.jsx';
import { Button } from './ui/button.jsx';
import { Card, CardContent, CardHeader } from './ui/card.jsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog.jsx';
import { Input } from './ui/input.jsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table.jsx';
import { AutoHeight } from './ui/auto-height.jsx';
import { Field, Figure, Loading, Notice, PageHeader, Progress } from './components.jsx';
import { count, credit, money, usd } from './format.js';
import { planFields, validatePlan } from './validate.js';

const operatorOnly = 'Operator access is required.';
const accountKind = type => (type === 'User' ? 'Personal account' : 'Organization');
const planValue = (field, value) => (field.kind === 'usd' ? usd(value) : field.kind === 'multiplier' ? `${value}×` : count(value));

// `limit` is the plan's monthly review limit.
function Reviews({ usage, limit }) {
  return <><Figure>{count(usage.reviews)}</Figure> <span className="text-muted-foreground">/ {limit ? <Figure>{count(limit)}</Figure> : 'off'}</span></>;
}

// What became of the findings on this repository's merged PRs, read when each PR closed. A
// changed line is a sign a finding was acted on, not proof, so it is shown as an upper bound.
function FindingOutcomes({ outcomes: { merged, unmerged } }) {
  const read = merged.changed + merged.unchanged;
  return <span className="col-span-full text-muted-foreground">
    {merged.findings
      ? <>Merged PRs: <Figure>{count(merged.findings)}</Figure> {merged.findings === 1 ? 'finding' : 'findings'} on <Figure>{count(merged.pulls)}</Figure> {merged.pulls === 1 ? 'PR' : 'PRs'}.{' '}
        <span title="The flagged line or a line next to it was edited before merge. An unrelated edit counts too, so this is at most the share acted on.">
          Lines changed after review: <Figure>{count(merged.changed)}</Figure>{read ? <> (<Figure>{Math.round(merged.changed / read * 100)}%</Figure>)</> : null}
        </span>, unchanged <Figure>{count(merged.unchanged)}</Figure>{merged.unknown ? <>, unknown <Figure>{count(merged.unknown)}</Figure></> : null}.
        {' '}Thumbs up <Figure>{count(merged.up)}</Figure>, down <Figure>{count(merged.down)}</Figure>, replies <Figure>{count(merged.replies)}</Figure>.</>
      : 'No findings on merged PRs yet.'}
    {unmerged.findings ? <> <Figure>{count(unmerged.findings)}</Figure> more on PRs closed without merging.</> : null}
  </span>;
}

function PlanSummary({ plan }) {
  return <div className="text-[13px]">
    <div><Figure>{count(plan.freeReviews)}</Figure> free · {plan.monthlyReviews ? <><Figure>{count(plan.monthlyReviews)}</Figure> limit</> : 'reviews off'}</div>
    <div className="text-muted-foreground"><Figure>{plan.multiplier}×</Figure> cost · <Figure>{usd(plan.minimumUsd)}</Figure> minimum</div>
  </div>;
}

function PlanDialog({ installation, defaults, onClose, onSaved }) {
  const prefix = useId();
  const [form, setForm] = useState(() => Object.fromEntries(planFields.map(f => [f.key, String(installation.plan[f.key])])));
  const [status, setStatus] = useState({ pending: false, submitted: false, error: null });
  const { errors, value } = validatePlan(form);
  const shown = status.submitted ? errors : {};

  async function submit(event) {
    event.preventDefault();
    const invalid = Object.keys(errors)[0];
    if (invalid) {
      setStatus({ pending: false, submitted: true, error: null });
      document.getElementById(`${prefix}-${invalid}`)?.focus();
      return;
    }
    setStatus({ pending: true, submitted: true, error: null });
    try {
      await api.savePlan(installation.id, value);
      onSaved();
    } catch (failure) {
      setStatus({ pending: false, submitted: true, error: failure.message });
    }
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Edit plan for {installation.account}</DialogTitle>
        <DialogDescription>The monthly review limit is a hard cap. Set it to 0 to turn reviews off for this organization.</DialogDescription>
      </DialogHeader>
      <form id={`${prefix}-form`} noValidate onSubmit={submit}>
        <div role="radiogroup" aria-label="Provider" className="mb-3 flex gap-2">
          {Object.entries(providerNames).map(([value, label]) => <Button key={value} type="button" role="radio" aria-checked={provider === value}
            variant={provider === value ? 'default' : 'outline'} disabled={status.pending} onClick={() => setProvider(value)}>{label}</Button>)}
        </div>
        {planFields.map(field => <Field key={field.key} id={`${prefix}-${field.key}`} label={field.label} error={shown[field.key]}
          help={<>Default: <Figure>{planValue(field, defaults[field.key])}</Figure></>}>
          <Input id={`${prefix}-${field.key}`} inputMode={field.kind === 'count' ? 'numeric' : 'decimal'} autoComplete="off"
            aria-invalid={shown[field.key] ? true : undefined} aria-describedby={`${prefix}-${field.key}-message`}
            value={form[field.key]} onChange={event => setForm(current => ({ ...current, [field.key]: event.target.value }))}/>
        </Field>)}
        {status.error && <Notice tone="error">{status.error}</Notice>}
      </form>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button type="submit" form={`${prefix}-form`} disabled={status.pending}>{status.pending ? 'Saving…' : 'Save plan'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

// Adds credit to an organization, or takes it away with a negative amount; the note is for
// operators and is not shown to the organization.
function CreditDialog({ installation, onClose, onSaved }) {
  const prefix = useId();
  const [form, setForm] = useState({ usd: '', note: '' });
  const [status, setStatus] = useState({ pending: false, submitted: false, error: null });
  const amount = Number(form.usd), note = form.note.trim();
  const errors = {
    ...(!form.usd.trim() || !Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1000 ? { usd: 'Enter an amount between -1000 and 1000, not zero.' } : {}),
    ...(!note || note.length > 200 ? { note: 'Say why, in up to 200 characters.' } : {}),
  };
  const shown = status.submitted ? errors : {};

  async function submit(event) {
    event.preventDefault();
    const invalid = Object.keys(errors)[0];
    if (invalid) {
      setStatus({ pending: false, submitted: true, error: null });
      document.getElementById(`${prefix}-${invalid}`)?.focus();
      return;
    }
    setStatus({ pending: true, submitted: true, error: null });
    try {
      await api.addCredit(installation.id, { usd: amount, note });
      console.info(`atmin review: ${amount} USD of credit added to installation ${installation.id}`);
      onSaved();
    } catch (failure) {
      setStatus({ pending: false, submitted: true, error: failure.message });
    }
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Add credit for {installation.account}</DialogTitle>
        <DialogDescription>It has <Figure>{credit(installation.creditUsd)}</Figure> now. A negative amount takes credit away.</DialogDescription>
      </DialogHeader>
      <form id={`${prefix}-form`} noValidate onSubmit={submit}>
        <Field id={`${prefix}-usd`} label="Amount in US dollars" error={shown.usd}>
          <Input id={`${prefix}-usd`} inputMode="decimal" autoComplete="off" aria-invalid={shown.usd ? true : undefined} aria-describedby={`${prefix}-usd-message`}
            value={form.usd} onChange={event => setForm(current => ({ ...current, usd: event.target.value }))}/>
        </Field>
        <Field id={`${prefix}-note`} label="Note" help="For operators only." error={shown.note}>
          <Input id={`${prefix}-note`} autoComplete="off" aria-invalid={shown.note ? true : undefined} aria-describedby={`${prefix}-note-message`}
            value={form.note} onChange={event => setForm(current => ({ ...current, note: event.target.value }))}/>
        </Field>
        {status.error && <Notice tone="error">{status.error}</Notice>}
      </form>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button type="submit" form={`${prefix}-form`} disabled={status.pending}>{status.pending ? 'Saving…' : 'Save credit'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

const providerNames = { bedrock: 'Amazon Bedrock', openrouter: 'OpenRouter' };
// The organization's own model key (Amazon Bedrock or OpenRouter): its reviews then run Luna on its account
// and take no free reviews or credit. Saving makes one small call with the key first; the key
// itself is never shown again, only its last four characters.
function ModelKeyDialog({ installation, onClose, onSaved }) {
  const prefix = useId();
  const [key, setKey] = useState('');
  const [status, setStatus] = useState({ pending: false, submitted: false, error: null });
  const current = installation.modelKey;
  const [provider, setProvider] = useState(current?.provider ?? 'bedrock');
  const name = providerNames[provider];
  const invalid = !/^[\x21-\x7e]{20,3000}$/.test(key.trim());
  const shown = status.submitted && invalid ? `Paste the whole ${name} API key.` : null;

  async function run(action, label) {
    setStatus({ pending: true, submitted: true, error: null });
    try {
      await action();
      console.info(`atmin review: model key ${label} for installation ${installation.id} (${provider})`);
      onSaved();
    } catch (failure) {
      console.info(`atmin review: model key ${label} failed for installation ${installation.id}: ${failure.message}`);
      setStatus({ pending: false, submitted: true, error: failure.message });
    }
  }
  function submit(event) {
    event.preventDefault();
    if (invalid) { setStatus({ pending: false, submitted: true, error: null }); document.getElementById(`${prefix}-key`)?.focus(); return; }
    run(() => api.setModelKey(installation.id, { provider, key: key.trim() }), 'set');
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Model key for {installation.account}</DialogTitle>
        <DialogDescription>
          {current ? <>Reviews run on its own {providerNames[current.provider]} key ending <Figure>{current.last4}</Figure>, set {current.updatedAt.slice(0, 10)}.</>
            : 'Reviews run on atmin’s model key.'} With its own key, reviews run GPT-6 Luna on its {name} account and use no free reviews or credit.
        </DialogDescription>
      </DialogHeader>
      <form id={`${prefix}-form`} noValidate onSubmit={submit}>
        <Field id={`${prefix}-key`} label={current ? `Replace with a new ${name} API key` : `${name} API key`} help="Checked with one small call before it is saved." error={shown}>
          <Input id={`${prefix}-key`} type="password" autoComplete="off" spellCheck={false} aria-invalid={shown ? true : undefined} aria-describedby={`${prefix}-key-message`}
            value={key} onChange={event => setKey(event.target.value)}/>
        </Field>
        {status.error && <Notice tone="error">{status.error}</Notice>}
      </form>
      <DialogFooter>
        {current && <Button variant="outline" disabled={status.pending} onClick={() => run(() => api.removeModelKey(installation.id), 'removed')}>Remove key</Button>}
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button type="submit" form={`${prefix}-form`} disabled={status.pending}>{status.pending ? 'Checking…' : 'Save key'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function Customers({ data, onEdit, onCredit, onModelKey }) {
  const [open, setOpen] = useState(() => new Set());
  const toggle = id => setOpen(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return <Card className="panel">
    <CardHeader className="panel-toolbar border-b">
      <h2 className="panel-title">Organizations</h2>
      <p className="text-[13px] text-muted-foreground">This month so far. Cost is what the model provider billed for each call. Billing applies the plan to reviews past the free allowance, paid from credit, and margin is billing minus cost.</p>
    </CardHeader>
    <AutoHeight>
      <Table className="panel-table">
        <TableHeader>
          <TableRow>
            <TableHead className="w-10"><span className="sr-only">Repositories</span></TableHead>
            <TableHead>Account</TableHead>
            <TableHead className="text-right max-md:hidden">Repositories</TableHead>
            <TableHead className="text-right max-md:hidden">Reviews</TableHead>
            <TableHead className="text-right max-md:hidden">Cost</TableHead>
            <TableHead className="text-right">Billing</TableHead>
            <TableHead className="text-right max-md:hidden">Margin</TableHead>
            <TableHead className="max-md:hidden">Plan</TableHead>
            <TableHead className="max-md:hidden"><span className="sr-only">Actions</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.installations.map(installation => {
            const expanded = open.has(installation.id);
            const { plan, usage, repositories } = installation;
            return <Fragment key={installation.id}>
              <TableRow>
                <TableCell>
                  <Button variant="ghost" size="icon-sm" aria-expanded={expanded} aria-controls={`repositories-${installation.id}`}
                    aria-label={`${expanded ? 'Hide' : 'Show'} repositories for ${installation.account}`} onClick={() => toggle(installation.id)}>
                    <ChevronRight aria-hidden="true" className={expanded ? 'rotate-90' : ''}/>
                  </Button>
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-medium">{installation.account}</span>
                    {installation.removed && <Badge variant="outline">Removed</Badge>}
                    {installation.suspended && <Badge variant="outline">Suspended</Badge>}
                  </div>
                  <div className="text-[13px] text-muted-foreground">{accountKind(installation.accountType)}</div>
                  <div className="text-[13px] md:hidden"><Reviews usage={usage} limit={plan.monthlyReviews}/> reviews</div>
                  <div className="mt-2 flex flex-wrap gap-2 md:hidden">
                    <Button variant="outline" size="sm" onClick={() => onEdit(installation)}>Edit plan</Button>
                    <Button variant="outline" size="sm" onClick={() => onCredit(installation)}>Add credit</Button>
                    <Button variant="outline" size="sm" onClick={() => onModelKey(installation)}>Model key</Button>
                  </div>
                </TableCell>
                <TableCell className="text-right max-md:hidden"><Figure>{repositories.length}</Figure></TableCell>
                <TableCell className="text-right max-md:hidden"><Reviews usage={usage} limit={plan.monthlyReviews}/></TableCell>
                <TableCell className="text-right max-md:hidden"><Figure>{usd(usage.knownUsd)}</Figure></TableCell>
                <TableCell className="text-right">
                  <Figure>{usd(usage.estimatedUsd)}</Figure>
                  {usage.unknownCostReviews > 0 && <div className="text-[13px] text-muted-foreground">{usage.unknownCostReviews} unsettled</div>}
                </TableCell>
                <TableCell className="text-right max-md:hidden"><Figure>{usd(usage.estimatedUsd - usage.knownUsd)}</Figure></TableCell>
                <TableCell className="max-md:hidden">
                  <PlanSummary plan={plan}/>
                  {plan.custom && <div className="text-[13px] text-muted-foreground">Custom{plan.updatedBy ? ` · set by ${plan.updatedBy}` : ''}</div>}
                  <div className={`text-[13px] ${installation.creditUsd <= 0 && usage.reviews >= plan.freeReviews ? 'text-destructive' : 'text-muted-foreground'}`}><Figure>{credit(installation.creditUsd)}</Figure> credit</div>
                  <div className="text-[13px] text-muted-foreground">{installation.card ?? 'No card'}{installation.topUpUsd ? <>, auto top-up <Figure>{money(installation.topUpUsd)}</Figure></> : ''}</div>
                  {installation.topUpFailed && <div className="text-[13px] text-destructive">Auto top-up stopped: {installation.topUpFailed}</div>}
                  {installation.modelKey && <div className="text-[13px] text-muted-foreground">Own {providerNames[installation.modelKey.provider]} key ending <Figure>{installation.modelKey.last4}</Figure></div>}
                  <div className={`text-[13px] ${installation.storage.mb > installation.storage.limitMb ? 'text-destructive' : 'text-muted-foreground'}`}>
                    <Figure>{count(installation.storage.mb)}</Figure> of <Figure>{count(installation.storage.limitMb)}</Figure> MB stored
                  </div>
                </TableCell>
                <TableCell className="text-right max-md:hidden">
                  <div className="flex justify-end gap-2">
                    <Button variant="outline" size="sm" onClick={() => onEdit(installation)}>Edit plan</Button>
                    <Button variant="outline" size="sm" onClick={() => onCredit(installation)}>Add credit</Button>
                    <Button variant="outline" size="sm" onClick={() => onModelKey(installation)}>Model key</Button>
                  </div>
                </TableCell>
              </TableRow>
              {expanded && <TableRow id={`repositories-${installation.id}`} className="hover:bg-transparent">
                <TableCell colSpan={9} className="bg-muted/40 py-3 whitespace-normal">
                  {repositories.length
                    ? <ul className="admin-repositories">
                      {repositories.map(repository => <li key={repository.id}>
                        <span className="min-w-0 break-all">{repository.name}</span>
                        <span className="status">{repository.enabled ? 'On' : 'Paused'}</span>
                        <span className="text-right"><Figure>{count(repository.reviews)}</Figure> <span className="text-muted-foreground">{repository.reviews === 1 ? 'review' : 'reviews'}</span></span>
                        <FindingOutcomes outcomes={repository.outcomes}/>
                      </li>)}
                    </ul>
                    : <p className="text-muted-foreground">No connected repositories.</p>}
                </TableCell>
              </TableRow>}
            </Fragment>;
          })}
          {!data.installations.length && <TableRow><TableCell colSpan={9} className="empty-cell">No organization has installed atmin review.</TableCell></TableRow>}
        </TableBody>
      </Table>
    </AutoHeight>
  </Card>;
}

function Operator() {
  const admin = useResource('admin', () => api.admin());
  const [editing, setEditing] = useState(null);
  const [crediting, setCrediting] = useState(null);
  const [keying, setKeying] = useState(null);
  const data = admin.data;
  const error = admin.error && (admin.error.status === 403 ? operatorOnly : admin.error.message);
  return <>
    <PageHeader title="Admin">Plans, usage, cost and credit for each organization that installed atmin review.</PageHeader>
    <div className="grid grid-cols-1 gap-4">
      {error && <Notice tone="error">{error}</Notice>}
      {!data && admin.loading && <Loading>Loading organizations</Loading>}
      {data && <>
        <Card className="max-w-[560px]">
          <CardHeader><h2 className="panel-title">Reviews in the last 24 hours</h2></CardHeader>
          <CardContent className="grid gap-3">
            <p className="flex items-baseline gap-2">
              <Figure className="text-[28px] leading-none">{count(data.limits.reviewsToday)}</Figure>
              <span className="text-muted-foreground">of <Figure>{count(data.limits.maxReviewsPerDay)}</Figure></span>
            </p>
            <Progress value={data.limits.reviewsToday} max={data.limits.maxReviewsPerDay} label="Reviews started in the last 24 hours"/>
            <p className="text-[13px] text-muted-foreground">The global backstop counts reviews started in the last 24 hours across every organization.</p>
          </CardContent>
        </Card>
        <Customers data={data} onEdit={setEditing} onCredit={setCrediting} onModelKey={setKeying}/>
      </>}
    </div>
    {editing && data && <PlanDialog installation={editing} defaults={data.defaults} onClose={() => setEditing(null)}
      onSaved={() => { setEditing(null); admin.reload(); }}/>}
    {crediting && <CreditDialog installation={crediting} onClose={() => setCrediting(null)} onSaved={() => { setCrediting(null); admin.reload(); }}/>}
    {keying && <ModelKeyDialog installation={keying} onClose={() => setKeying(null)} onSaved={() => { setKeying(null); admin.reload(); }}/>}
  </>;
}

export function AdminPage({ operator }) {
  if (!operator) return <><PageHeader title="Admin"/><Notice tone="error">{operatorOnly}</Notice></>;
  return <Operator/>;
}
