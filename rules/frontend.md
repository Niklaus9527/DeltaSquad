# Universal Frontend Engineering Rules

*Framework-agnostic principles applicable to React, Vue, Next.js, Svelte, Angular, and TypeScript/JavaScript web applications.*

---

## 1. Separation of Concerns
Keep three layers cleanly decoupled:
1. **API / Transport Layer:** Network requests, DTO-to-ViewModel mapping, error normalization, and retry/cancellation handling.
2. **State & Domain Logic Layer:** Hooks, stores, form validation, and business rules — testable without mounting full pages.
3. **Presentational UI Layer:** Pure/focused components focused on layout, styling, and user interaction.

- **Anti-Pattern (Blocker):** Hardcoding raw `fetch`/RPC calls, backend error codes, or complex domain calculations inside deep leaf UI components.

## 2. Explicit Async & Edge States
- Every data-fetching or mutating flow must explicitly handle **loading**, **empty**, **error**, and **success** states.
- Guard against race conditions on rapid user interactions (stale request cancellation, debouncing, idempotent submit locking).

## 3. Contract Safety & Type Integrity
- Enforce strict typing at API boundaries (avoid silent `any` or unchecked type assertions).
- Validate untrusted external/URL/storage inputs before consuming them in state.

## 4. Internationalization (i18n), Accessibility & Performance
- If the project uses i18n, never hardcode user-facing display strings — route them through message bundles.
- Use semantic HTML, keyboard navigation support, and accessible labels (`aria-*`) for interactive controls.
- Avoid unnecessary re-renders, memory leaks (clean up timers/listeners/subscriptions), and unbounded bundle bloat.

## 5. Verification & Gate 3 Visual Sign-Off
- Unit-test pure state/logic and critical user flows (e.g., Vitest / Jest / Testing Library / Playwright).
- Because text `git diff` cannot verify visual polish, Gate 3 Delivery Reports must note which routes/states require human visual verification in a real browser or Storybook.
