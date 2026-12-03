# Universal Algorithm & ML Engineering Rules

*Language-agnostic principles for engineered algorithms, numerical/geometry kernels, data pipelines, and inference services (Python, C++, Rust, Go).*

---

## 1. Pure Core vs. I/O & Serving Separation
- Isolate deterministic mathematical/algorithmic logic from file I/O, network serving, serialization, and orchestration glue so the core algorithm can be unit-tested cleanly in isolation.

## 2. Determinism & Reproducibility
- All randomized or stochastic routines must accept an explicit RNG seed; unit tests must be 100% deterministic.
- Separate configuration/hyperparameters from algorithmic code.

## 3. Numerical Stability & Boundary Rigor
- Explicitly test and guard against empty inputs, single-element inputs, extreme scales, zero-division, integer overflow, and `NaN` / `Inf` propagation.
- Use appropriate floating-point tolerance assertions (`isclose` / epsilon bounds) instead of brittle exact equality where numerical error exists.

## 4. Complexity & Resource Discipline
- Document time and space complexity in `.workflow/02-design.md` (flag accidental quadratic $O(N^2)$ regressions or unbounded memory growth).
- Verify memory cleanup and streaming/batching behavior on large inputs.

## 5. Baseline & Regression Gates
- For optimization or model-serving changes, Gate 2 must specify quantitative acceptance metrics (accuracy/quality delta, latency p95/p99, memory ceiling) and verify no silent regression before Gate 3.

> Note: DeltaSquad is ideal for **engineered algorithm implementation, refactoring, and pipeline delivery**. Open-ended research exploration (e.g. unconstrained model architecture discovery) is better done interactively before locking a Gate 2 spec.
