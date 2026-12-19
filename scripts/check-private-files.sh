#!/usr/bin/env bash
# Fails if private planning material is tracked or staged, or if gitleaks finds secrets.
# Run before every commit (locally) and in CI on every PR.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
status=0

# 1. Nothing under docs/planning/ may be tracked or staged.
tracked="$(git ls-files -- docs/planning)"
staged="$(git diff --cached --name-only -- docs/planning)"
if [[ -n "$tracked$staged" ]]; then
  echo "ERROR: files under docs/planning/ are tracked or staged. This folder is private and must stay untracked:" >&2
  printf '%s\n' "$tracked" "$staged" | sort -u | sed '/^$/d;s/^/  /' >&2
  status=1
fi

# 2. docs/planning/ must be gitignored.
if ! git check-ignore -q docs/planning/.probe; then
  echo "ERROR: docs/planning/ is not covered by .gitignore." >&2
  status=1
fi

# 3. Secret scan. Fail closed in CI; locally warn when gitleaks is not installed.
if command -v gitleaks >/dev/null 2>&1; then
  gitleaks protect --staged --redact --no-banner || status=1
elif [[ "${CI:-}" == "true" ]]; then
  echo "ERROR: gitleaks is required in CI but is not installed." >&2
  status=1
else
  echo "WARNING: gitleaks is not installed; secret scan skipped. Install it before pushing anything." >&2
fi

exit "$status"
