import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PilotConfig } from './config.js';
import type { Store } from './store.js';
import { perInstallation, maxRepositories, defaultPlan, type Repositories } from './repositories.js';
import type { DashboardConfig, ReviewSettings } from './settings.js';
import { appJwt } from './api.js';
import { StripeError, creditAmounts, topUpBelowUsd, type Billing } from './billing.js';

import { history, pullViews, readReview, livePulls, latestJobs, verifiedRepositories, monthlyUsage, chargeCredit } from './dashboard-view.js';
import { outcomeSummary } from './outcomes.js';
import { checkModelKey, keyPattern, modelKeyProviders } from './model-keys.js';
import type { ModelKeyProvider } from './store.js';
export { history } from './dashboard-view.js';

const version = 'atmin.review.v1';
const maxRepositoryKb = 2 * 1024 * 1024;
const sessionCookie = '__Host-atmin-review';
const flowCookie = '__Host-atmin-review-oauth';
const random = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const cookie = (name: string, value: string, seconds: number) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`;
const cookies = (request: IncomingMessage) => new Map((request.headers.cookie ?? '').split(';').map(part => part.trim().split('=')) as [string, string][]);
const json = (response: ServerResponse, code: number, body: unknown) => {
  response.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  response.end(JSON.stringify(body));
};
const redirect = (response: ServerResponse, location: string) => {
  response.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); response.end();
};
class Denied extends Error {}
interface User { id: number; login: string; }
interface Session { token: string; user: User; expires: number; }
interface Installation { id: number; account: string; accountType: string; }
const login = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9-]{1,39}$/.test(value);
const accountType = (value: unknown) => typeof value === 'string' && /^[A-Za-z]{1,20}$/.test(value);
const manageUrl = (i: Installation) => `https://github.com/${i.accountType === 'Organization' ? `organizations/${encodeURIComponent(i.account)}/` : ''}settings/installations/${i.id}`;

// `app` lets operators list every installation of the App; without it there is no admin panel.
// `billing` is set when a Stripe key is configured; without it no credit can be bought, so
// reviews past the free ones run only on credit an operator adds.
export function dashboard(config: PilotConfig, options: DashboardConfig, store: Store, settings: ReviewSettings, fetcher: typeof fetch = fetch, repositories?: Repositories, app?: { id: string; key: string }, billing?: Billing) {
  // Sessions live in this one process, at most five per GitHub user, so a restart signs everyone
  // out and tokens never touch disk. Several web workers would need shared encrypted sessions.
  const sessions = new Map<string, Session>();
  // A sign-in in progress lives only in its own cookie, signed with a key this process made, so
  // no number of unfinished sign-ins can fill memory or lock others out (1,000 requests to
  // /auth/github used to refuse every sign-in for ten minutes). A restart ends sign-ins in progress.
  const flowKey = randomBytes(32);
  const mac = (value: string) => createHmac('sha256', flowKey).update(value).digest('base64url');
  const verifierOf = (state: string) => mac(`verifier:${state}`);
  // Finished sign-ins, so a callback is not replayed while its cookie is valid. When full the
  // oldest is forgotten; GitHub still refuses a code used twice.
  const used = new Map<string, number>();
  const flowOf = (value: string | undefined): { state: string; returnTo: string } | null => {
    const [state, expires, returnTo, signature, ...rest] = (value ?? '').split('.');
    if (!state || !expires || returnTo === undefined || !signature || rest.length) return null;
    const expected = Buffer.from(mac(`${state}.${expires}.${returnTo}`)), given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given) || Number(expires) <= Date.now()) return null;
    return { state, returnTo: Buffer.from(returnTo, 'base64url').toString('utf8') };
  };
  const callback = `${options.origin}/auth/github/callback`;
  const initial = { config, store, settings };
  const api = async (path: string, token: string, repositoryId = config.repositoryId): Promise<any> => {
    const response = await fetcher(`https://api.github.com${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' }, redirect: 'manual', signal: AbortSignal.timeout(8000) });
    // GitHub redirects old names to an immutable repository ID after a rename.
    // Follow only this configured ID on api.github.com, never an arbitrary Location.
    if (response.status === 301 && /^\/repos\/[^/]+\/[^/?]+$/.test(path)
      && response.headers.get('location') === `https://api.github.com/repositories/${repositoryId}`) {
      return api(`/repositories/${repositoryId}`, token, repositoryId);
    }
    if ([401, 403, 404].includes(response.status)) throw new Denied();
    if (!response.ok) throw new Error('GitHub unavailable');
    return response.json();
  };
  const operator = (user: User) => (options.operators ?? []).includes(user.id);
  const listed = async (token: string, installationId: number) => {
    const repositories: { id: number; full_name: string; installationId: number }[] = [];
    for (let page = 1; page <= 10; page++) {
      const result = await api(`/user/installations/${installationId}/repositories?per_page=100&page=${page}`, token);
      if (!Array.isArray(result.repositories)) throw new Error('Invalid GitHub response');
      for (const repo of result.repositories) {
        if (!Number.isSafeInteger(repo.id) || repo.id < 1 || typeof repo.full_name !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo.full_name)) throw new Error('Invalid GitHub repository');
        repositories.push({ id: repo.id, full_name: repo.full_name, installationId });
      }
      if (result.repositories.length < 100) return repositories;
    }
    throw new Error('Installation exceeds pilot repository listing limit');
  };
  // Hosted mode: installation IDs come only from GitHub's list for this user, never from a
  // request or the install callback. Any installation connects its own repositories; each
  // is held to its monthly plan, so a new installation spends at most its free reviews.
  const installations = async (token: string) => {
    const found: Installation[] = [];
    for (let page = 1; page <= 3; page++) {
      const result = await api(`/user/installations?per_page=100&page=${page}`, token);
      if (!Array.isArray(result.installations)) throw new Error('Invalid GitHub response');
      for (const installation of result.installations) {
        if (!Number.isSafeInteger(installation?.id) || installation.id < 1 || !login(installation.account?.login) || !accountType(installation.account?.type)) throw new Error('Invalid GitHub installation');
        found.push({ id: installation.id, account: installation.account.login, accountType: installation.account.type });
      }
      if (result.installations.length < 100) break;
      if (page === 3) throw new Error('User exceeds pilot installation listing limit');
    }
    // The bootstrap installation stays first, so existing defaults and links are unchanged.
    return found.sort((a, b) => Number(b.id === config.installationId) - Number(a.id === config.installationId)).slice(0, 20);
  };
  const available = async (token: string) => {
    if (!repositories) return { installations: [], repositories: await listed(token, config.installationId) };
    const found = await installations(token), repos = [];
    for (const installation of found) repos.push(...await listed(token, installation.id));
    return { installations: found, repositories: repos };
  };
  const authorize = async (token: string, target = config) => {
    // Names and callback installation_id are never authority. Check canonical
    // identity, current admin permission, and user/installation intersection.
    const repo = await api(`/repos/${target.repository}`, token, target.repositoryId);
    if (repo.id !== target.repositoryId || repo.full_name !== target.repository || repo.permissions?.admin !== true) throw new Denied();
    if (!(await available(token)).repositories.some(r => r.id === target.repositoryId && r.full_name === target.repository && r.installationId === target.installationId)) throw new Denied();
    return repo as { size?: unknown };
  };
  // Every installation of the App, read with the App's own credentials for operators.
  const appInstallations = async () => {
    const found: (Installation & { createdAt: string | null; suspended: boolean })[] = [];
    for (let page = 1; page <= 10; page++) {
      const response = await fetcher(`https://api.github.com/app/installations?per_page=100&page=${page}`, { headers: { Authorization: `Bearer ${appJwt(app!.id, app!.key)}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' }, redirect: 'manual', signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error('GitHub unavailable');
      const values = await response.json();
      if (!Array.isArray(values)) throw new Error('Invalid GitHub response');
      for (const i of values) {
        if (!Number.isSafeInteger(i?.id) || i.id < 1 || !login(i.account?.login) || !accountType(i.account?.type)) throw new Error('Invalid GitHub installation');
        found.push({ id: i.id, account: i.account.login, accountType: i.account.type,
          createdAt: Number.isFinite(Date.parse(i.created_at)) ? new Date(i.created_at).toISOString() : null, suspended: Boolean(i.suspended_at) });
      }
      if (values.length < 100) return found;
    }
    throw new Error('App exceeds installation listing limit');
  };
  // Credit is read after charging the installation's settled reviews, so it is current.
  const credit = (installation: number) => { chargeCredit(repositories!, installation); return repositories!.balance(installation); };
  const customer = (installation: number) => {
    const { plan, updatedAt } = repositories!.plan(installation), { perRepository, knownUsd, ...usage } = monthlyUsage(repositories!, installation);
    const creditUsd = credit(installation), record = repositories!.billing(installation);
    // A grant's note is the operator's; the organization sees only that atmin added or took credit.
    const credits = repositories!.creditHistory(installation).map(({ kind, usd, created, receipt }) => ({ kind, usd, date: new Date(created).toISOString(), receipt }));
    return { plan: { ...plan, custom: updatedAt !== null }, usage, creditUsd,
      billing: billing ? { card: record?.card ?? null, expires: record?.expires ?? null, email: record?.email ?? null, amounts: creditAmounts.map(cents => cents / 100),
        topUp: { usd: record?.topUpCents ? record.topUpCents / 100 : null, belowUsd: topUpBelowUsd, failed: record?.topUpFailed ?? null }, history: credits } : null };
  };
  const adminView = (installation: number) => {
    const { plan, updatedAt, updatedBy } = repositories!.plan(installation), { perRepository, ...usage } = monthlyUsage(repositories!, installation), record = repositories!.billing(installation);
    return { plan: { ...plan, custom: updatedAt !== null, updatedAt: updatedAt === null ? null : new Date(updatedAt).toISOString(), updatedBy }, usage,
      creditUsd: credit(installation), card: record?.card ?? null, topUpUsd: record?.topUpCents ? record.topUpCents / 100 : null, topUpFailed: record?.topUpFailed ?? null,
      modelKey: repositories!.keys?.view(installation) ?? null,
      storage: { mb: Math.round(Object.values(repositories!.stored(installation)).reduce((a, b) => a + b, 0) / 1024 ** 2), limitMb: repositories!.storageLimitMb() },
      repositories: repositories!.of(installation).map(entry => ({ id: entry.config.repositoryId, name: entry.config.repository, enabled: entry.store.enabled(), reviews: perRepository.get(entry.config.repositoryId) ?? 0, outcomes: outcomeSummary(entry.store) })) };
  };
  const body = async (request: IncomingMessage) => {
    let bytes = 0; const chunks: Buffer[] = [];
    for await (const chunk of request) { bytes += chunk.length; if (bytes > 4096) return { tooLarge: true as const }; chunks.push(chunk); }
    try { return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }; }
    catch { return { invalid: true as const }; }
  };
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    let url: URL;
    try { url = new URL(request.url ?? '/', options.origin); }
    catch { json(response, 400, { error: 'Invalid request URL.' }); return true; }
    if (!url.pathname.startsWith('/api/review/') && !url.pathname.startsWith('/auth/github')) return false;
    for (const [key, value] of sessions) if (value.expires <= Date.now()) sessions.delete(key);
    const jar = cookies(request), sessionId = hash(jar.get(sessionCookie) ?? ''), session = sessions.get(sessionId);
    try {
      if (request.method === 'GET' && url.pathname === '/auth/github') {
        const state = random(), verifier = verifierOf(state);
        const repository = url.searchParams.get('repository') ?? '', review = url.searchParams.get('review') ?? '';
        const repositories = url.searchParams.getAll('repository').length, reviews = url.searchParams.getAll('review').length;
        const returnTo = repositories !== 1 || reviews > 1 || !/^[1-9][0-9]{0,15}$/.test(repository) ? '/'
          : !reviews ? `/?repository=${repository}` : /^[a-zA-Z0-9-]{1,100}$/.test(review) ? `/?repository=${repository}#review/${review}` : '/';
        const signed = `${state}.${Date.now() + 600_000}.${Buffer.from(returnTo).toString('base64url')}`;
        response.setHeader('Set-Cookie', cookie(flowCookie, `${signed}.${mac(signed)}`, 600));
        const query = new URLSearchParams({ client_id: options.clientId, redirect_uri: callback, state,
          code_challenge: hash(verifier), code_challenge_method: 'S256' });
        redirect(response, `https://github.com/login/oauth/authorize?${query}`); return true;
      }
      if (request.method === 'GET' && url.pathname === '/auth/github/callback') {
        const state = url.searchParams.get('state') ?? '', code = url.searchParams.get('code');
        const flow = flowOf(jar.get(flowCookie));
        for (const [key, expires] of used) if (expires <= Date.now()) used.delete(key);
        if (!flow || state !== flow.state || used.has(state) || !code || code.length > 500 || url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length !== 1) {
          redirect(response, '/?signin=expired'); return true;
        }
        used.set(state, Date.now() + 600_000);
        if (used.size > 10_000) used.delete(used.keys().next().value!);
        response.setHeader('Set-Cookie', cookie(flowCookie, '', 0));
        if (sessions.size >= 1000) { redirect(response, '/?signin=busy'); return true; }
        const exchanged = await fetcher('https://github.com/login/oauth/access_token', { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: options.clientId, client_secret: options.clientSecret, code, redirect_uri: callback, code_verifier: verifierOf(flow.state), ...(repositories ? {} : { repository_id: String(initial.config.repositoryId) }) }), redirect: 'error', signal: AbortSignal.timeout(8000) });
        if (!exchanged.ok) throw new Error('Token exchange failed');
        const grant = await exchanged.json();
        if (typeof grant.access_token !== 'string' || !/^ghu_[a-zA-Z0-9]{10,255}$/.test(grant.access_token)
          || grant.token_type?.toLowerCase() !== 'bearer' || (grant.expires_in !== undefined && (!Number.isSafeInteger(grant.expires_in) || grant.expires_in < 1))) throw new Denied();
        const user = await api('/user', grant.access_token);
        if (!Number.isSafeInteger(user.id) || user.id < 1 || typeof user.login !== 'string' || !/^[a-zA-Z0-9-]{1,39}$/.test(user.login)) throw new Denied();
        // Hosted mode admits any GitHub user: with no installation they see the install link.
        if (!repositories) await authorize(grant.access_token);
        const id = random(), seconds = Math.min(3600, grant.expires_in ?? 3600);
        sessions.delete(sessionId);
        const mine = [...sessions].filter(([, s]) => s.user.id === user.id).sort((a, b) => a[1].expires - b[1].expires);
        for (const [key] of mine.slice(0, Math.max(0, mine.length - 4))) sessions.delete(key);
        sessions.set(hash(id), { token: grant.access_token, user: { id: user.id, login: user.login }, expires: Date.now() + seconds * 1000 });
        response.setHeader('Set-Cookie', [cookie(sessionCookie, id, seconds), cookie(flowCookie, '', 0)]);
        redirect(response, flow.returnTo); return true;
      }
      if (request.method === 'GET' && url.pathname === '/api/review/v1/session' && !session) {
        json(response, 200, { version, user: null, ...(options.appSlug ? { installUrl: `https://github.com/apps/${options.appSlug}/installations/new` } : {}) }); return true;
      }
      if (!session) { json(response, 401, { error: 'Sign in with GitHub to continue.' }); return true; }
      // Every state-changing request must come from the dashboard's own page; a POST also carries
      // JSON, which a cross-site form cannot send. A DELETE has no body.
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        if (request.headers.origin !== options.origin || (request.method === 'POST' && request.headers['content-type'] !== 'application/json')) {
          json(response, 403, { error: 'Reload this page before trying again.' }); return true;
        }
      }
      if (request.method === 'POST') {
        if (url.pathname === '/api/review/v1/logout') {
          sessions.delete(sessionId); response.setHeader('Set-Cookie', cookie(sessionCookie, '', 0)); json(response, 200, { ok: true }); return true;
        }
      }
      if (url.pathname.startsWith('/api/review/v1/admin')) {
        if (!repositories || !app) { json(response, 404, { error: 'Not found.' }); return true; }
        if (!operator(session.user)) { json(response, 403, { error: 'Operator access is required.' }); return true; }
        // Operators are GitHub user IDs from local config; recheck that the session's token is still theirs.
        if ((await api('/user', session.token)).id !== session.user.id) throw new Denied();
        const listed = await appInstallations();
        const known = new Set([...listed.map(i => i.id), ...repositories.installations(), ...repositories.planned()]);
        // The installation an admin change names: exactly one `installation` parameter, a known one.
        const targetInstallation = () => {
          const values = url.searchParams.getAll('installation');
          return values.length === 1 && /^[1-9][0-9]{0,15}$/.test(values[0]!) && known.has(Number(values[0])) ? Number(values[0]) : null;
        };
        if (request.method === 'GET' && url.pathname === '/api/review/v1/admin') {
          json(response, 200, { version, limits: { maxReviewsPerDay: initial.config.maxReviewsPerDay, reviewsToday: repositories.reviewsToday() }, defaults: defaultPlan,
            installations: [...known].map(id => {
              const github = listed.find(i => i.id === id), connected = repositories.of(id)[0];
              return { id, account: github?.account ?? connected?.config.repository.split('/')[0] ?? null, accountType: github?.accountType ?? null,
                createdAt: github?.createdAt ?? null, suspended: github?.suspended ?? false, removed: !github, ...adminView(id) };
            }), checkedAt: new Date().toISOString() }); return true;
        }
        if (request.method === 'POST' && url.pathname === '/api/review/v1/admin/plan') {
          const target = targetInstallation();
          if (target === null) { json(response, 404, { error: 'Installation not found.' }); return true; }
          const read = await body(request);
          if ('tooLarge' in read) { json(response, 413, { error: 'Request too large.' }); return true; }
          try { repositories.setPlan(target, 'value' in read ? read.value : undefined, session.user.id); }
          catch { json(response, 400, { error: 'Use whole review counts up to 100000 and a multiplier and minimum between 0 and 10.' }); return true; }
          const { plan, usage } = adminView(target);
          json(response, 200, { plan, usage }); return true;
        }
        if (request.method === 'POST' && url.pathname === '/api/review/v1/admin/credit') {
          const target = targetInstallation();
          if (target === null) { json(response, 404, { error: 'Installation not found.' }); return true; }
          const read = await body(request);
          if ('tooLarge' in read) { json(response, 413, { error: 'Request too large.' }); return true; }
          const value = 'value' in read ? read.value as { usd?: unknown; note?: unknown } : null;
          try {
            if (!value || typeof value !== 'object' || Object.keys(value).some(key => !['usd', 'note'].includes(key))) throw new Error('Invalid grant');
            repositories.grant(target, value.usd, value.note, session.user.id);
          } catch { json(response, 400, { error: 'Add or take between $0.01 and $1,000, with a note of up to 200 characters.' }); return true; }
          json(response, 200, { creditUsd: adminView(target).creditUsd }); return true;
        }
        // An organization's own model key: checked with one call before it is saved, never returned.
        if (url.pathname === '/api/review/v1/admin/model-key' && ['POST', 'DELETE'].includes(request.method ?? '')) {
          const target = targetInstallation();
          if (target === null) { json(response, 404, { error: 'Installation not found.' }); return true; }
          const keys = repositories.keys;
          if (!keys) { json(response, 404, { error: 'Not found.' }); return true; }
          if (!keys.ready) { json(response, 503, { error: 'The service has no ATMIN_REVIEW_KEY_SECRET, so it cannot store or use keys.' }); return true; }
          if (request.method === 'DELETE') { keys.remove(target, session.user.id); json(response, 200, { modelKey: null }); return true; }
          const read = await body(request);
          if ('tooLarge' in read) { json(response, 413, { error: 'Request too large.' }); return true; }
          const value = 'value' in read ? read.value as { provider?: unknown; key?: unknown } : null;
          if (!value || typeof value !== 'object' || Object.keys(value).some(key => !['provider', 'key'].includes(key))
            || !modelKeyProviders.includes(value.provider as ModelKeyProvider) || typeof value.key !== 'string' || !keyPattern.test(value.key.trim())) {
            json(response, 400, { error: 'Choose Amazon Bedrock or OpenRouter and paste its whole API key.' }); return true;
          }
          const provider = value.provider as ModelKeyProvider, key = value.key.trim();
          const refused = await checkModelKey(provider, key, fetcher);
          if (refused) { json(response, 400, { error: refused }); return true; }
          keys.set(target, provider, key, session.user.id);
          json(response, 200, { modelKey: keys.view(target) }); return true;
        }
        json(response, 404, { error: 'Not found.' }); return true;
      }
      let { config, store, settings } = initial;
      let connections;
      if (repositories) {
        const { installations: owned, repositories: visible } = await available(session.token);
        connections = { ...(options.appSlug ? { installUrl: `https://github.com/apps/${options.appSlug}/installations/new` } : {}),
          maxRepositories: perInstallation,
          installations: owned.map(i => ({ ...i, manageUrl: manageUrl(i), ...customer(i.id) })),
          repositories: visible.map(repo => {
            const entry = repositories.entries.get(repo.id);
            return { id: repo.id, name: repo.full_name, installationId: repo.installationId, connected: Boolean(entry), ...(entry ? { enabled: entry.store.enabled() } : {}) };
          }) };
        const selected = url.searchParams.get('repository');
        if (url.searchParams.getAll('repository').length > 1 || (selected !== null && !/^[1-9][0-9]{0,15}$/.test(selected))) {
          json(response, 400, { error: 'Choose a repository.' }); return true;
        }
        if (request.method === 'POST' && url.pathname === '/api/review/v1/connect') {
          const candidate = visible.find(repo => repo.id === Number(selected));
          if (!candidate) throw new Denied();
          const repo = await authorize(session.token, { ...config, repositoryId: candidate.id, repository: candidate.full_name, installationId: candidate.installationId });
          // Each review fetches the repository's full history onto a disk every customer shares.
          if (!repositories.entries.has(candidate.id) && (!Number.isSafeInteger(repo.size) || (repo.size as number) > maxRepositoryKb)) {
            process.stderr.write(`atmin review: repository ${candidate.id} not connected: GitHub size ${String(repo.size)} KB, limit ${maxRepositoryKb} KB\n`);
            json(response, 409, { error: `atmin reviews repositories up to 2 GB, and ${candidate.full_name} is larger. Contact atmin.` }); return true;
          }
          if (!repositories.entries.has(candidate.id) && repositories.of(candidate.installationId).length >= perInstallation) { json(response, 409, { error: `An organization can connect up to ${perInstallation} repositories.` }); return true; }
          if (!repositories.entries.has(candidate.id) && repositories.entries.size >= maxRepositories) { json(response, 409, { error: 'atmin cannot connect more repositories right now. Contact atmin.' }); return true; }
          const entry = repositories.connect(candidate.id, candidate.full_name, candidate.installationId);
          process.stderr.write(`atmin review: repository ${candidate.id} connected from installation ${candidate.installationId} by GitHub user ${session.user.id}\n`);
          json(response, 200, { repository: { id: entry.config.repositoryId, name: entry.config.repository, enabled: entry.store.enabled() } }); return true;
        }
        if (request.method === 'POST' && ['/api/review/v1/billing/checkout', '/api/review/v1/billing/confirm', '/api/review/v1/billing/top-up'].includes(url.pathname)) {
          const target = url.searchParams.get('installation'), installation = owned.find(i => String(i.id) === target);
          if (!billing || url.searchParams.getAll('installation').length !== 1 || !installation) { json(response, 404, { error: 'Organization not found.' }); return true; }
          // Credit pays for the organization's reviews, so an admin of one of its connected repositories manages it.
          let admin = operator(session.user);
          for (const entry of repositories.of(installation.id)) {
            if (admin) break;
            try { await authorize(session.token, entry.config); admin = true; }
            catch (error) { if (!(error instanceof Denied)) throw error; }
          }
          if (!admin) { json(response, 403, { error: `Only an admin of a repository connected in ${installation.account} can manage its billing.` }); return true; }
          const read = await body(request);
          if ('tooLarge' in read) { json(response, 413, { error: 'Request too large.' }); return true; }
          const value = 'value' in read && read.value && typeof read.value === 'object' && !Array.isArray(read.value) ? read.value as Record<string, unknown> : null;
          const only = (key: string) => value !== null && Object.keys(value).length === 1 && key in value;
          // Amounts arrive in dollars and must be ones credit is sold in.
          const cents = only('usd') && typeof value!.usd === 'number' && creditAmounts.includes(value!.usd * 100) ? value!.usd * 100 : null;
          if (url.pathname.endsWith('/checkout')) {
            if (cents === null) { json(response, 400, { error: 'Choose an amount of credit.' }); return true; }
            json(response, 200, { url: await billing.checkout(installation.id, installation.account, cents, session.user.id) }); return true;
          }
          if (url.pathname.endsWith('/top-up')) {
            const off = only('usd') && value!.usd === null;
            if (!off && cents === null) { json(response, 400, { error: 'Choose an amount for auto top-up.' }); return true; }
            if (!off && !repositories.billing(installation.id)?.paymentMethod) { json(response, 409, { error: 'Buy credit once first; that saves the card auto top-up charges.' }); return true; }
            repositories.setTopUp(installation.id, off ? null : cents, session.user.id);
            // Turned on below the threshold, it buys credit now rather than after the next review.
            if (!off) await billing.topUp(installation.id);
            json(response, 200, customer(installation.id)); return true;
          }
          if (!only('session') || typeof value!.session !== 'string') { json(response, 400, { error: 'Invalid checkout.' }); return true; }
          try {
            const added = await billing.confirm(installation.id, value!.session, session.user.id);
            json(response, 200, { addedUsd: added.usd, card: added.card, ...customer(installation.id) });
          } catch (error) {
            if (!(error instanceof StripeError) || ![400, 409].includes(error.status)) throw error;
            process.stderr.write(`atmin review: credit for installation ${installation.id} not added on return from Checkout: ${error.message}\n`);
            json(response, 409, { error: 'Stripe has not confirmed this payment. If you paid, the credit is added within the hour.' });
          }
          return true;
        }
        const isSession = request.method === 'GET' && url.pathname === '/api/review/v1/session';
        if (selected === null && !isSession) { json(response, 400, { error: 'Choose a repository.' }); return true; }
        let id = selected === null ? undefined : Number(selected);
        if (selected === null) for (const candidate of visible) {
          const entry = repositories.entries.get(candidate.id);
          if (!entry) continue;
          try { await authorize(session.token, entry.config); id = candidate.id; break; }
          catch (error) { if (!(error instanceof Denied)) throw error; }
        }
        const entry = id === undefined ? undefined : repositories.entries.get(id);
        if (!entry || !visible.some(repo => repo.id === id && repo.full_name === entry.config.repository)) {
          if (selected !== null) { json(response, 404, { error: 'Repository not available.' }); return true; }
          json(response, 200, { version, user: session.user, operator: operator(session.user), repository: null, connections }); return true;
        }
        ({ config, store, settings } = entry);
      }
      await authorize(session.token, config);
      const scopedApi = (path: string) => api(path, session.token, config.repositoryId);
      if (request.method === 'GET' && ['/api/review/v1/session', '/api/review/v1/dashboard'].includes(url.pathname)) {
        const [live, repositories] = await Promise.all([
          livePulls(config, scopedApi),
          verifiedRepositories(config, latestJobs(store), scopedApi),
        ]);
        json(response, 200, { version, user: session.user, operator: operator(session.user), ...(connections ? { connections } : {}),
          repository: { id: config.repositoryId, name: config.repository, installationId: config.installationId, enabled: store.enabled() },
          settings: settings.current(), models: settings.models.map(m => ({ id: m.id, label: m.label, provider: m.profile.provider, model: m.profile.model, maxUsd: m.profile.maxUsd })),
          limits: { maxReviewsPerDay: config.maxReviewsPerDay }, runs: history(config, store), pulls: pullViews(config, store, live, repositories),
          pullLimit: 100, checkedAt: new Date().toISOString() }); return true;
      }
      if (request.method === 'GET' && url.pathname.startsWith('/api/review/v1/reviews/')) {
        const id = url.pathname.slice('/api/review/v1/reviews/'.length);
        const job = /^[a-zA-Z0-9-]{1,100}$/.test(id) ? store.get(id) : undefined;
        if (!job) { json(response, 404, { error: 'Review not found.' }); return true; }
        const [live, repositories] = await Promise.all([
          livePulls(config, scopedApi),
          verifiedRepositories(config, [job], scopedApi),
        ]);
        json(response, 200, { version, ...readReview(config, job, live.find(p => p.pr === job.pr), repositories),
          runs: history(config, store, job.pr) }); return true;
      }
      if (request.method === 'POST' && ['/api/review/v1/settings', '/api/review/v1/enabled'].includes(url.pathname)) {
        const read = await body(request);
        if ('tooLarge' in read) { json(response, 413, { error: 'Request too large.' }); return true; }
        if ('invalid' in read) { json(response, 400, { error: 'Invalid settings.' }); return true; }
        const value = read.value as any;
        if (url.pathname.endsWith('/enabled')) {
          if (!value || typeof value.enabled !== 'boolean' || Object.keys(value).length !== 1) { json(response, 400, { error: 'Invalid repository selection.' }); return true; }
          store.enable(value.enabled); json(response, 200, { enabled: store.enabled() }); return true;
        }
        try { settings.validate(value); }
        catch { json(response, 400, { error: 'Choose an available model and stay within the displayed limits.' }); return true; }
        const saved = settings.save(value);
        process.stderr.write(`atmin review: review settings of repository ${config.repositoryId} set to ${JSON.stringify(saved)} by GitHub user ${session.user.id}\n`);
        json(response, 200, { settings: saved });
        return true;
      }
      json(response, 404, { error: 'Not found.' });
    } catch (error) {
      if (error instanceof Denied) { sessions.delete(sessionId); response.setHeader('Set-Cookie', cookie(sessionCookie, '', 0)); }
      else process.stderr.write(`atmin review: dashboard ${request.method} ${url.pathname} failed: ${error instanceof Error ? `${error.name}: ${error.message.slice(0, 200)}` : 'non-error thrown'}\n`);
      if (url.pathname === '/auth/github/callback') redirect(response, `/?signin=${error instanceof Denied ? 'denied' : 'unavailable'}`);
      else json(response, error instanceof Denied ? 403 : 503, { error: error instanceof Denied ? 'Repository administrator access is required. Sign in again if your access changed.' : 'GitHub or the review service is unavailable. Try again shortly.' });
    }
    return true;
  };
}
