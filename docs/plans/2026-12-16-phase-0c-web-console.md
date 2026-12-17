# Phase 0C Web Console Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A browser console, served by the controller, for first setup, sign-in with 2FA, adding and checking servers, and watching operations live.

**Architecture:** `apps/web` is a React app that Vite builds to static files. The controller loads those files into memory at start and serves them beside the API, so there is one address, one cookie and no CORS. The console uses only the public API.

**Tech Stack:** React 19.3, Vite 8.4, TanStack Query 5.108, Tailwind 4.3, `qrcode-generator` 2.0. Tests: Vitest, Playwright 1.66 with axe.

**Spec:** [`dbpilot.md`](../../dbpilot.md): FR-06, FR-04 (API part), NFR-10.

## Decisions

| Topic | Choice | Why | Rejected |
|---|---|---|---|
| Serving | Controller serves the built files from memory, from a fixed list | No file path comes from a request | nginx, `@fastify/static` |
| Live updates | Ask again every second while an operation is active | Simple, and it survives tunnel drops | WebSocket, server-sent events |
| Page addresses | About 30 lines of our own code | Six pages, and fewer packages on the machine that reaches every database | React Router |
| 2FA QR code | Drawn in the browser | The secret goes to no other service | QR web service |
| Browser for tests | Downloaded to `.browsers/` in the project, git-ignored | Nothing is installed globally | Playwright's shared cache |
| Users page | List and invite only | Human test 0.6 needs a Viewer | Full user management, in a later slice |

## Global Constraints

- Nothing is installed globally.
- WCAG 2.2 AA: every page passes axe in light and dark, works with the keyboard, and pasting codes and passwords is allowed.
- Content Security Policy allows only our own files: no inline script, no outside address.
- Passwords, keys and codes are never put in the URL, `localStorage`, `sessionStorage` or the query cache.
- Roles are checked by the API. The console only hides what a role cannot use.
- Text from servers is shown as text, never as HTML.

## Review Focus

1. The 10 backup codes are shown once. The user switches to a password manager and comes back: the codes must still be there. *(Task 4)*
2. The user edits the address after the fingerprint was shown: the old fingerprint must not be used for the new address. *(Task 5)*
3. The controller or tunnel goes away while an operation is watched: the page says that its state is old, and recovers by itself. *(Task 6)*
4. The session ends or another person signs in on the same tab: no data of the first person stays on screen. *(Task 4)*
5. A button is pressed twice: one request. *(Task 5)*

## New routes

| Route | Access | Returns |
|---|---|---|
| `GET /api/state` | public | `{ step: 'setup' \| 'signed_out' \| 'enroll_2fa' \| 'verify_2fa' \| 'signed_in', user: { email, role } \| null, hasRecoveryKey: boolean \| null }`. `hasRecoveryKey` is set only for an Owner |
| `GET /api/operations` | all roles | `{ operations }`, the newest 50 |
| `GET /api/operations/:id` | all roles | One operation with its steps, or 404 |

---

### Task 1: Operation and state routes

**Files:** modify `packages/store/src/{operation-store,key-ring}.ts`, `apps/api/src/{app,access.test}.ts`, `apps/api/src/routes/session.ts`; create `apps/api/src/routes/operations.ts` and its test.

**Produces:** `SqliteOperationStore.view(id): OperationView`, `.list(limit): OperationView[]` where `OperationView = OperationRecord & { createdAt: string; updatedAt: string }`; `KeyRing.hasRecoveryKey(): boolean`.

- [ ] Failing tests: newest first; 404 for an unknown id; access matrix rows; each `step` value; a Viewer gets `hasRecoveryKey: null`; an expired session is `signed_out`
- [ ] Implement, run, commit `feat(api): show operations and the sign-in state`

### Task 2: Serve the console

**Files:** create `apps/api/src/web-files.ts`, `apps/api/src/__tests__/web-files.test.ts`; modify `app.ts`, `controller.ts`, `main.ts`.

**Produces:** `loadWebFiles(dir: string): WebFiles | null`; `AppDeps.web: WebFiles | null`.

- [ ] Failing tests: `/` and `/operations/x` give the page; `/api/nope`, `/assets/nope.js` and `/../package.json` give 404; a foreign `Host` gives 403; security headers on every response; hashed files are cached for a year, the page is not; a missing build prints how to build and the API still starts
- [ ] Implement, run, commit `feat(api): serve the web console`

### Task 3: Console project

**Files:** create `apps/web/{package.json,tsconfig.json,vite.config.ts,index.html}`, `apps/web/src/{main.tsx,App.tsx,api.ts,router.tsx,ui.tsx,index.css}`, `playwright.config.ts`, `apps/web/e2e/fixtures.ts`.

**Produces:** `request<T>(method, path, body?): Promise<T>` that throws `ApiError { status, code, message }` (`status` 0 when the controller cannot be reached); `useSubmit(work)` returning `{ busy, error, submit }`; scripts `pnpm build`, `pnpm test:e2e`, `pnpm browser:install`; a fixture that starts a real controller, a real SSH test server and a browser.

- [ ] Failing browser test: the first page asks for the setup code and has no axe findings
- [ ] Implement, run, commit with Task 4

### Task 4: Setup, sign-in and 2FA

**Files:** create `apps/web/src/pages/{SignIn,TwoFactor,Access}.tsx`, `apps/web/e2e/sign-in.spec.ts`.

- [ ] Failing browser tests: complete setup with the QR secret; codes stay after the window loses and regains focus; sign-in with a backup code; wrong password message; invite code; recovery key is created and the reminder goes away; a session that ended returns to sign-in and shows no old data; sign out
- [ ] Implement, run, commit `feat(web): add setup, sign-in and 2FA`

### Task 5: Servers

**Files:** create `apps/web/src/pages/{Servers,AddServer}.tsx`, `apps/web/e2e/servers.spec.ts`.

- [ ] Failing browser tests: add a server end to end with a key file; "does not match" saves nothing; going back asks for the fingerprint again; a wrong address is explained; a double click sends one request; check shows findings; a changed host key is refused with a clear message; a Viewer sees no add or check button; server text with HTML is shown as text
- [ ] Implement, run, commit `feat(web): add and check servers`

### Task 6: Live operations

**Files:** create `apps/web/src/pages/{Operations,Operation}.tsx`, `apps/web/e2e/operations.spec.ts`.

- [ ] Failing browser tests: steps change without a reload; `unknown` and `needs_operator` explain what they mean; a stopped controller shows "not up to date" and the page recovers after a restart; requests stop when the operation is finished; empty list explains itself
- [ ] Implement, run, commit `feat(web): watch operations live`

### Task 7: Documents and full check

- [ ] Update `docs/README.md`, `docs/02-tech-stack.md`, `docs/03-implementation-plan.md`, `docs/04-setup-guide.md`, tests 0.1 to 0.6
- [ ] Run typecheck, all tests, browser tests and `pnpm audit`. Look at each page in light and dark, wide and 320 px
- [ ] Commit `docs: explain the web console`

## What this slice leaves out

- **Starting, retrying or cancelling operations.** No operation type exists before slice 1A, so the operations page is empty on a real install until then.
- Removing users, changing roles, API tokens and the audit log in the console. The API has them.
- Clusters, backups and monitoring pages. They arrive with their own slices.
