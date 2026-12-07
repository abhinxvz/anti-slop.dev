# AntiSlop CLI

AntiSlop is a deterministic static-analysis CLI and JavaScript/TypeScript library. It can scan, fix, validate and optionally refactor source code.

## Installation

```powershell
npm install -g @sahil390/antislop-dev
```

The package includes both executable names:

```powershell
antislop --help
anti-slop --help
```

Node.js 20 or newer is required.

The runtime requirement follows `@google/genai` (Node.js `>=20`). The CLI was live-verified on Windows x64. The native credential-store dependency publishes binaries for Windows x64/ia32/arm64, macOS x64/arm64, Linux x64 and arm64 (glibc/musl), Linux ARMv7 and RISC-V 64 (glibc), and FreeBSD x64. Secure credential storage additionally requires a supported platform backend; Linux needs a Secret Service provider such as GNOME Keyring or KWallet.

## Quick start

```powershell
antislop scan .
antislop scan src --format json --no-upload
antislop scan src --offline --no-html
antislop scan src --fix --verify --authorize-validation
```

Supported report formats include `terminal`, `html`, `markdown`, `json`, `sarif`, and `github-pr`.

## Language coverage

| Language | Discovery | Deterministic analysis | Gemini AI | Fix/refactor |
| --- | --- | --- | --- | --- |
| JavaScript / TypeScript (including JSX/TSX and module variants) | Yes | Yes | Yes | Yes |
| CSS, Vue, Svelte | Yes | No | Yes | No |
| Python (`.py`, `.pyi`, `.pyw`) | Yes | No | Yes | No |
| C / C++ (including common header/source variants) | Yes | No | Yes | No |
| Java | Yes | No | Yes | No |
| Go | Yes | No | Yes | No |
| Rust | Yes | No | Yes | No |
| Other recognized source types | Yes | No | No | No |

Deterministic SWC rules, metrics, and fixes are limited to JavaScript/TypeScript. AI-enabled languages use the existing consent-gated Gemini skills, prompts, and model configuration; no language-specific parser or prompt is bundled. Other recognized source languages are reported as unsupported rather than clean.

AI scanning remains bounded by default. `--deep` requests every AI-eligible discovered file. Reports include per-file deterministic and AI statuses; when no JavaScript/TypeScript file is locally analyzed, the deterministic score and quality gate are unavailable.

An enforced CI/PR gate fails when deterministic analysis is unavailable; an unavailable score is never treated as a passing gate.

Deterministic `--fix` and verified `refactor` currently require JavaScript/TypeScript files. Existing explicitly authorized compiler, build, and test commands remain available for any project.

## AI consent

Gemini analysis and verified refactoring require separate explicit consent:

```powershell
antislop scan src --ai --ai-consent --no-upload
antislop refactor src/example.ts --ai-consent
```

Configure a Gemini API key once using hidden terminal input:

```powershell
antislop config set-key
antislop config status
antislop config test-key
antislop config remove-key
```

The key is stored in the operating system credential store and is never displayed. Windows Credential Manager and macOS Keychain are used on their respective platforms. Linux requires a Secret Service provider such as GNOME Keyring or KWallet; the CLI refuses to save to an insecure file or fall back to a non-persistent kernel keyring. For CI, continue using `GEMINI_API_KEY` or `GOOGLE_API_KEY` as a secret environment variable. Environment variables take precedence over the saved key.

An explicitly configured `ANTISLOP_HOME` uses a separate keyring entry, allowing isolated AntiSlop CLI profiles and tests.

If no key is configured, create one at [Google AI Studio](https://aistudio.google.com/app/apikey), then run `antislop config set-key` or configure `GEMINI_API_KEY` in CI. The `--ai-model <model>` option uses the existing Gemini model configuration. Gemini credentials are independent from Supabase/dashboard authentication. Persisted AI source consent is separate from API key configuration and validation authorization.

Use `--deep` for all eligible files. The default AI scan remains bounded.

## Verified refactoring

Preview a refactor without writing:

```powershell
antislop refactor src/example.ts --ai-consent
```

Preview, review the exact candidate diff and verification summary, then apply after interactive approval:

```powershell
antislop refactor src/example.ts --ai-consent --apply
```

Refactoring never executes model-generated shell commands and never uploads source by default.

## Validation authorization

Compiler/build/test verification is opt-in and separate from AI consent:

```powershell
antislop scan src --validate --authorize-validation
antislop scan src --validate --authorize-validation --validate-cmd "npm test"
antislop refactor src/example.ts --ai-consent --apply --validate --authorize-validation
```

Authorization may be saved for a project with `--save-validation-auth`.

## Offline mode and deterministic fixes

```powershell
antislop scan src --offline --no-upload
antislop scan src --fix
```

`--offline` disables Gemini and dashboard network requests. Deterministic `--fix` behavior does not require Gemini.

## Dashboard authentication

Authentication is optional:

```powershell
antislop auth login --browser
antislop auth status
antislop auth logout
```

Browser login is the default for `antislop auth login`.
Use `--no-upload` to disable dashboard synchronization. Use `--token` or `ANTISLOP_TOKEN` for explicit token-based synchronization.

## Library usage

```javascript
const { analyzeSource, applyEditsToSource } = require('@anti-slop/npm-package');
const result = analyzeSource('export const value = 1;', 'sample.ts');
```

