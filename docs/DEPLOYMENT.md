# Deployment — free, no visitor login, zero cost

The deployable surface is `web/` only: one self-contained `index.html`
(~30 KB) plus `_headers`. No backend, database, secrets, or build step.
Visitors need no account and no credentials; roles are chosen on the home
page. All options below were checked on 2026-12-26 against official
docs/pricing pages.

## Verified options compared

| Host | Free? | New account needed? | Private repo OK? | Key limits (free) | Sleep? | Source |
|---|---|---|---|---|---|---|
| GitHub Pages | Yes, public repos only on Free | No (existing GitHub account) | **No** — Free includes "GitHub Pages in public repositories"; private-repo Pages is a Pro feature | Repo must be public on Free | No | https://docs.github.com/en/get-started/learning-about-github/githubs-plans |
| Netlify | Yes, $0, hard cap, never charged on Free | Yes — sign in with GitHub | Personal private repo not explicitly confirmed on fetched official pages (organization-owned private repos require Pro) — verify at import | Credit-based Free (new accounts): 300 credits/month hard limit; production deploy 15 credits, bandwidth 20 credits/GB, requests 2 credits/10k; sites pause if credits run out. This ~30 KB demo uses a negligible fraction | No | https://docs.netlify.com/manage/billing/billing-for-credit-based-plans/how-credits-work/ |
| **Cloudflare Pages (chosen)** | Yes | Yes — free Cloudflare account | Yes | 500 builds/month, 1 at a time, 20,000 files/site, 25 MiB/file, 100 projects/account; static-asset requests free and unlimited | No | https://developers.cloudflare.com/pages/platform/limits |
| Vercel Hobby | Yes, personal/non-commercial only | Yes | Yes | 100 GB Fast Data Transfer/month, 1M CDN requests/month (official pricing page); personal/non-commercial use only per Terms; no extra usage purchasable on Hobby | No | Vercel pricing/docs (vercel.com), checked 2026-12-26 |
| Render static site | Yes | Yes | Not explicitly verified on fetched official pages | Static sites free to deploy; Hobby workspace: 5 GB bandwidth/month, 500 build minutes/month. (Free *web services* sleep after 15 min idle — not used here; this is a static site) | No for static | Render pricing + free-tier docs (render.com), checked 2026-12-26 |
| Hugging Face Static Space | Yes, "free for everyone" | Yes | Space visibility selectable | Static HTML served without compute; needs `sdk: static` README in a Space repo; public Space = source visible, protected visibility is paid | No | https://huggingface.co/docs/hub/spaces-sdks-static |

### Why not zero-signup?

Keeping the repository **private** with a durable public URL, zero new
signup, and zero payment is not available from the providers above:
GitHub Pages on the Free plan requires a public repository. Making the
repo public just for hosting was rejected — the repo stays private, and
the one-time host sign-in below is the smallest possible step. (Temporary
no-account deploy URLs that expire unless claimed were also rejected:
the link must be durable.)

## Chosen route: Cloudflare Pages, connect the private GitHub repo

Why: it is the only checked host whose official docs explicitly support
private repositories on the free plan, static-asset requests are free and
unlimited, there is no sleep/pause risk at demo traffic levels, and
visitors need no login. It needs one free Cloudflare account (email
sign-up/verification) — that one-time step is the price of keeping the
repository private. `web/_headers` is honoured natively.

### Exact steps (under 2 minutes, one time)

Prerequisite: the current project files are pushed to the private GitHub
repo `blind-rfq-award-desk` (branch `main`).

1. Create a free account at Cloudflare and verify the email. Choose the
   Free plan; do not start a paid trial. (Official pages checked did not
   state a credit-card requirement for the free tier — if a card is ever
   requested, stop; it is not needed for this route.)
2. Dashboard: **Workers & Pages → Create → Pages → Import an existing
   Git repository → GitHub**; authorise and grant access to only the
   `blind-rfq-award-desk` repository.
3. **Begin setup**: production branch `main`, framework preset None,
   build command empty, build output directory `web`.
4. **Save and Deploy.** Cloudflare returns a public URL like
   `https://blind-rfq-award-desk.pages.dev`.
5. Open the URL in a private/incognito window to confirm it loads with
   no login, then put the URL in `README.md` under "Live demo".

### Updating the live site

Push to `main` on GitHub; Cloudflare Pages redeploys automatically
(500 builds/month free — far above demo needs). Verify the live URL
after each deploy.

### Rollback

Cloudflare dashboard → the Pages project → Deployments → pick a previous
production deployment → **Rollback**. Or revert the commit on GitHub and
let it redeploy. There is no server state, so rollback is only a file
swap. (Deployments are retained 30 days / 100 most recent on Free.)

### Alternative routes (configs pre-built in repo root)

- **Vercel Hobby** (`vercel.json`, output `web`): sign in with GitHub,
  import the private repo — fewest clicks, but Hobby is restricted to
  personal/non-commercial use, so it is the fallback, not the default.
- **Netlify** (`netlify.toml`, publish `web`): sign in with GitHub and
  import; note personal-private-repo support was not explicitly
  confirmed on the official pages checked, and the credit cap can pause
  the site if exhausted.
- **Render static site** (`render.yaml`): free static hosting; smaller
  bandwidth allowance.
- Temporary no-account deploy URLs (Cloudflare Drop / Vercel Drop,
  ~1 hour unless claimed; Netlify Drop is password-protected until
  claimed) were rejected: the link must be durable and open.

## What is NOT deployed

Only `web/` is published. `src/`, `tests/`, `docs/`, and any local-only
notes are not part of the site and are not reachable from the public URL.
The Python core remains the correctness engine in the repo; the deployed
demo mirrors its invariants in the browser with seeded demo state.
