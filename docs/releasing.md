# Releasing

Maintainers use this page. `npm run release` takes a version from nothing to a release npm serves, with one approval by the account owner on npmjs.com between two runs:

```sh
npm run release -- 0.1.5    # bump PR, merge, install check, tag, stage
# the owner approves the staged version on npmjs.com
npm run release -- 0.1.5    # tap, pin, site
```

The run goes through these steps in order:

0. Before the run, write the version's notes in a draft GitHub release titled `v<version>`. The body links each pull request it describes by its full URL.
1. The script reads that draft and puts its body in a pull request that moves the version. It merges the pull request once CI passes.
2. A tarball of the merged commit gets installed twice, to prove it installs.
3. Then the tag `v<version>` goes out at that commit.
4. Next, the `release` workflow stages the tagged commit on npm, with provenance. That run also builds the Claude Code plugin's tree from that commit and publishes it to the `plugin` branch, tagged `plugin-v<version>`.
5. Once the npm and plugin jobs pass, the workflow publishes the draft GitHub release from the body of the merged release pull request. It refuses when the draft and the pull request differ.
6. Once the account owner approves the staged version, npm serves it.
7. The Homebrew formula moves to it. Then an install from `plugin-v<version>`, with no `node_modules`, has to start the plugin's server before the Claude Code marketplace pin moves to that tag.
8. Last, the documentation site shows the version.

A release ends only once npm serves the version, the tag `plugin-v<version>` exists and GitHub publishes the release. Its `plugin.json` must declare the version, and an install from it must start the plugin's server. The marketplace pin must name that tag and its commit, and the site must show the version. [The plugin branch](#the-plugin-branch) gives the plugin's part.

## Running it over SSH

`npm run release` starts with `scripts/release-check.js`, which refuses a Node that cannot strip TypeScript types, and a `PATH` with no `gh` on it. Each refusal says that nothing changed and gives the command that works. On this machine that command puts `$HOME/.local/bin` and `$HOME/.local/node/bin` ahead of the rest, as `PATH=$HOME/.local/bin:$HOME/.local/node/bin:$PATH` does. Naming the prefix in the command is what an ssh session needs, because that shell's `PATH` supplies neither, and the Node it does find may reject the script before its first line runs.

## Trusted publishing from the release workflow

`.github/workflows/release.yml` stages the package through npm's [trusted publishing](https://docs.npmjs.com/trusted-publishers). GitHub gives the job a short-lived OIDC token, and npm accepts it because the package's settings on npmjs.com name this trust:

- the owner `elecnix` and the repository `bellwether`;
- the workflow file `release.yml`;
- the environment `npm`.

The trust allows `npm stage publish` and no direct publish, as npm advises, so each version waits for the account owner's approval at [the staged packages page](https://www.npmjs.com/settings/elecnix/staged-packages). npm offers this account a passkey rather than an authenticator app, so the approval happens in a browser. No npm token sits in the workflow, and the releasing machine doesn't need an npm login, since it only reads the registry. npm attaches provenance on its own, because the repository and the package are public.

The workflow starts when a tag that matches `v*` reaches GitHub. A `plugin-v*` tag doesn't match it. It refuses a tag whose version differs from `package.json` or `.claude-plugin/plugin.json`, and a tagged commit that `origin/main` doesn't carry.

The workflow then runs `npm ci` and stages the version with npm 12, because trusted publishing needs npm 11.5.1 or later. When npm already serves the version, the workflow stages nothing and passes, so a rerun after the approval is safe. Last, it reads `npm view` every 10 seconds for up to a minute. A staged version that npm doesn't serve yet still ends the run green, with a notice that gives the approval page, the stage line from npm's output, and the rerun to start after the approval.

The `github-release` job runs after the npm and plugin jobs. `scripts/release-publish.ts` finds the merged pull request whose head is `release/<version>` and whose merge commit is the tagged commit. It reads the draft release and requires the same tag, the title `v<version>` and a nonempty body. When the draft body and the pull request body differ only in line endings or trailing blank space, it publishes the pull request body. Any other difference refuses by name, and the release stays a draft.

Renaming the workflow file stops every publish until the trust on npmjs.com specifies the new file.

## The stages of a run

Each run reads where the release stands, then takes it to the end:

1. Once npm serves the version, the script makes sure the tag `v<version>` is at the release commit, the commit that set the version. A rerun of the same release finds its tag already there, and passes. A tag at another commit stops the run and prints both shas, because nothing rewrites a tag.

   Then the script bumps `Formula/bellwether.rb` in `elecnix/homebrew-tap`. It downloads the tarball and writes the new `url` and `sha256` on a `bellwether-<version>` branch through the GitHub API. Then it opens the pull request and merges it once the tap's CI passes. The script leaves a formula alone when the formula already points at the version, or when the version is older than npm's `latest`. A failed tag push stops the run before the formula moves, so a rerun repeats both.

   Then the script installs the plugin from `plugin-v<version>` and stops the run there unless the server starts. [The plugin branch](#the-plugin-branch) gives that check. Next, it moves the `bellwether` entry in `elecnix/claude-plugins`'s `.claude-plugin/marketplace.json` to that tag: `ref` names `plugin-v<version>` and `sha` names its commit. It does this on the same branch name, through the same API calls. A Claude Code session installs the plugin from that ref. When a release leaves the ref behind, it reaches the Homebrew tap and the daemon, but not a session started from the marketplace, and that session runs an adapter older than the daemon. When the entry already specifies the tag and its commit, a rerun leaves it alone. Pass `--skip-pin` to leave the pin for a person.

   Next, it reads [the documentation site](https://elecnix.github.io/bellwether/) until the byline on its first page shows the version. The `pages` workflow deploys the site from `main`, which carries the version since the release pull request merged. It reads the page every 30 seconds for up to 15 minutes, because a deploy takes about two minutes and GitHub Pages lets a CDN serve a cached copy for ten more.

   When the site still shows another version after 15 minutes, the run fails. Its error gives the URL, the version on the page and the version released. Re-run the `pages` workflow, or run `npm run site` and inspect `_site/index.html`, then run the release again.

   On a machine without network access to the site, pass `--skip-site`. The script then prints that it skipped the site, and you open the page and check its byline yourself.

2. If `origin/main` already declares the version, the script checks the pull requests merged into that commit, as [A pull request that merges during the gates](#a-pull-request-that-merges-during-the-gates) describes. It then checks out the commit that set the version in a `release-<version>` worktree beside the current one. After `npm ci` there, it checks that the packed tarball installs.

   The check installs the tarball into an empty global prefix and over the version npm serves as `latest`, each a throwaway prefix, then reads `bellwether --version` and `bellwether help`. A failed install stops the script before the tag, naming the case and npm's error.

   Then the script pushes the tag, which stages the version, as [trusted publishing](#trusted-publishing-from-the-release-workflow) describes. It finds the `release.yml` run for the release commit, waiting up to 3 minutes for GitHub to list it, and watches it with `gh monitor --run-id` until it ends. Once the run passes, the script reads npm for up to 2 minutes. When npm serves the version, it continues as in step 1.

   Otherwise the version waits for the owner's approval, which isn't a failure. The script prints the approval page and exits 0. The formula, the pin and the site stay as they are. Once the owner approves the version on npmjs.com, run the release again: npm serves the version, so the run starts at step 1.

   A red run stops the script with the run's URL and leaves the formula, the pin and the site alone. Once its log shows why it failed, `gh run rerun <run id> -R elecnix/bellwether --failed` repeats the run on the same commit, because pushing an unchanged tag again doesn't start a run.

   A run that GitHub never started ends `startup_failure`, and GitHub can't re-run it, so start a fresh one on the tag with `gh workflow run release.yml -R elecnix/bellwether --ref v<version>`. Once the run passes, run the release again.

3. While a pull request from `release/<version>` is open, the script waits for its CI with `gh monitor`. Once every check passes, it squash-merges. A failing check stops it and leaves the pull request open.

4. With none of those in place, the script first reads the draft GitHub release and refuses a missing draft, a published release, a tag or title other than `v<version>`, and an empty body. It also refuses an open `release/*` pull request, so one reviewed body waits at a time. Then it refuses a checkout with uncommitted changes, and an `origin/main` whose last `ci` run didn't pass. Next, it creates the `release-<version>` worktree from `origin/main` and runs `npm ci`. It stops on any pull request merged since the last release that the draft body does not link, as [Each merged pull request needs a link](#each-merged-pull-request-needs-a-link) describes. After that it checks that Vale runs and that the vendored prose styles are complete, then runs typecheck, the three test tiers and `doctor`. The integration tier builds the plugin's tree from `src/` and starts its server from a copy with no `node_modules`, so a change that breaks the plugin fails there. Then it bumps the version in `package.json` and `package-lock.json` and pushes `release/<version>` with a pull request whose body is the draft body. From there, it continues as in step 3.

   The prose gate in the unit tier needs Vale and the styles that `.vale.ini` applies. Git holds the styles under `.github/vale/styles`, so a new worktree has them and nothing downloads a rule. `scripts/check-vale-styles.sh` checks the copy before the tests start. When Vale doesn't run or a style directory has no rules, the run stops there, and its error says what to install or restore.

   Typecheck, tests and `doctor` run by hand in a new worktree need only `npm ci` first.

Run it again after any stop, whether a failed check, a timeout or a closed terminal, and it resumes from the same stage. The script runs on the machine's `gh` login, which needs write access to the three repositories. It doesn't use an npm login, a token or an Actions secret.

## The plugin branch

A Claude Code marketplace install copies one ref of this repository and doesn't install anything beside it, so that ref has to hold the plugin's compiled tree. `main` doesn't track that tree: two pull requests that both change `src/` would otherwise conflict in its bundles. A unit test fails a branch that tracks a file under `plugin/dist`.

The `plugin` job of `release.yml` runs after the npm job, on the tagged commit, with `contents: write`:

1. `node scripts/plugin-branch.ts publish <version>` builds the tree, and commits the release commit's files with the tree added. That commit's first parent is the previous `plugin` commit, its last parent is the release commit, and a `Built-from:` trailer names the release commit. One atomic push, never forced, sends the branch and the tag `plugin-v<version>`. The first release finds no `plugin` branch and starts it, with the release commit as the only parent.
2. `node scripts/plugin-branch.ts verify <version>` clones `plugin-v<version>` into a scratch directory with no `node_modules`. It checks that `package.json` and `.claude-plugin/plugin.json` declare the version and that the tree is complete. Then it runs `test/integration/plugin-install.test.ts` against the clone, which starts the manifest's server and reaches its daemon. It prints the tag's commit.

Any failed step turns the run red, and the release script then stops before the pin. On a rerun, the script finds the tag and checks that its tree came from this release commit. It doesn't push, because a tag the marketplace may pin never moves. A tag built from another commit stops the run with both commits named. Rerun a red job with `gh run rerun <run id> -R elecnix/bellwether --failed`.

`plugin.json` declares the version on every plugin commit, so Claude Code's update check, which compares versions, sees each release.

After the release, follow [upgrading.md](upgrading.md) on each machine.

## Checking what npm serves

The run bumps the Homebrew formula from the tarball it downloads, and reads the site byline. Both come from the registry, so read the registry's answers as well:

1. `npm view @elecnix/bellwether dist-tags.latest` prints the new version, once npm moves the `latest` tag.

2. Ask for `npm view @elecnix/bellwether@<version> version` and confirm the same version comes back, not a cached copy.

3. Take the URL from `npm view @elecnix/bellwether@<version> dist.tarball`, download that tarball, and hash it with `shasum -a 256`. Compare the result with the `sha256` in the tap formula.

4. Read the byline on the site's first page. It shows the version.

## The hash in a formula

`dist/build.json` records a `builtAt` stamp that every build writes afresh, so a tarball packed after a build differs from one packed before it in that file and in no other.

Their `sha256` values differ with it. On 2026-11-28 the 0.1.13 release produced three hashes for one tree, from three packs.

Compare extracted trees instead of hashes. Unpack the registry's tarball beside a local pack and run `diff -r`, which reports the build stamp and nothing else.

The formula's `sha256` is the hash of the tarball npm serves, because `brew install` fetches that URL. A hash from a local pack would point at an artifact the registry does not have.

## The release body comes from a draft GitHub release

A version's notes live in its draft GitHub release, not in this repository. Before the release run, create that draft:

```sh
gh release create v0.1.38 --draft --title v0.1.38 --notes-file notes.md
```

Describe the change in the body: what someone can now do, and what now happens. Link each pull request the body describes by its full URL:

```markdown
- A parent can now do an example thing.
  ([#123](https://github.com/elecnix/bellwether/pull/123))
```

At the start, the script reads the draft once, when it opens the release pull request, and copies that body verbatim into the pull request. Reviewers then read that description as the text that publishes. A generated section never joins the body. When the workflow publishes, it reads the draft again and refuses when the two differ, apart from line endings and trailing blank space. If you edit the draft after the pull request opens, update the pull request body too.

A missing draft stops the run, and so does a published release, a tag or title other than `v<version>`, and an empty body. Every refusal specifies the release and says that it pushed and published nothing. The script never falls back to pull request titles or commit subjects, so an empty release cannot publish by accident.

A `pr-body` prose check reads that description, as it reads any other. Its findings arrive in a comment on the pull request and do not block the merge. Vale's `prose` job checks the pages under `docs/`, not the release body.

## Each merged pull request needs a link

The 0.1.7 description listed four wire entries but left out three changes a person would want to read about:

- an adopted session gaining `parent_report` ([#152](https://github.com/elecnix/bellwether/pull/152))
- the roster line ([#154](https://github.com/elecnix/bellwether/pull/154))
- retirement removing a worktree ([#151](https://github.com/elecnix/bellwether/pull/151))

None of them was a wire feature, so nothing prompted an entry ([#157](https://github.com/elecnix/bellwether/issues/157)).

Before its gates, the script lists the pull requests merged into `origin/main` since the commit that set `package.json` to the previous release. Main takes squash merges, so the number at the end of each first-parent subject names the pull request. Each one's labels come from `gh pr view`. The release stops when a pull request has none of these:

- a link to it in the draft release body, in the full form `https://github.com/elecnix/bellwether/pull/<number>`;
- the `prs` of a `FEATURES` entry for a tool, request, notice or argument under this version;
- the `release-note: none` label, for a change a person would not read about. Examples are a test fix, a typo, a dependency bump and a fix to the release tooling.

The error lists each such pull request with its title, and gives the draft command that adds its link and the label command. It stops before any push or tag.

### A pull request that merges during the gates

GitHub squash-merges the release branch into `origin/main` as main stands at that moment. A pull request that merged while the gates ran goes out in the release, although the check before the gates never saw it ([#211](https://github.com/elecnix/bellwether/issues/211)). So the script checks again before it pushes the tag. It lists the pull requests from the previous release commit up to the release commit, and reads the release pull request body, which the workflow publishes. When one pull request has no link there and no `FEATURES` entry, the release stops before the tag.

Link that pull request in both the draft release and the release pull request body, or give it the `release-note: none` label. A wire change can instead name its pull request in `FEATURES`. Then run the script again.

### A draft edited after review

Editing the draft after the release pull request opens does not change the reviewed body. The `github-release` job compares the two bodies before it publishes, and it specifies the draft and the pull request when they differ. It publishes nothing, and the release stays a draft. Restore one body from the other, then rerun the workflow.

### A pull request that deletes another's record

Suppose a commit has the current `main` as its parent but contains the tree of an older checkout. Its squash merge writes that older tree over `main`, which deletes every pull request merged since then. Nothing in CI fails. Each deleted feature took its tests with it, and what remains still compiles. `e16cc52`, the squash of [#289](https://github.com/elecnix/bellwether/pull/289), deleted three merged pull requests this way ([#296](https://github.com/elecnix/bellwether/issues/296)).

The `merged-work` check fails a pull request whose diff against its merge base removes an entry from `FEATURES`. That diff starts at the merge base, so a branch behind `main` passes, and an entry the pull request added itself never shows as removed. Run `npm run check:merged-work -- --base origin/main` to get the same answer locally.

To remove merged work on purpose, a person applies the `removes-merged-work` label and writes the reason in the description.

The check reads the `FEATURES` table. A reverted code change with no entry passes it, as does a deletion of something that has none. It runs only on a pull request, so a commit pushed or merged outside one never meets it.

## A release that changes the daemon protocol

Changing `DAEMON_PROTOCOL` in `src/daemon/protocol.ts` needs a new entry in `PROTOCOL_HISTORY` beside it. The entry says whether the change breaks the protocol before it. A daemon serves every protocol back to the newest breaking entry, so a change that only adds doesn't drop any session.

`npm run release` compares the value with the published `latest`, and prints a notice before the tag push when it moves. Prefer an additive change, which doesn't need a new number. A new request or tool still gets an entry in `src/daemon/features.ts`, with the protocol and release that bring it, the pull request, and a one-sentence summary, so a newer session can name it when an older daemon refuses it. The draft release body also links its pull request, like any other change.

The tag stages a release as soon as it reaches GitHub, and the owner's approval publishes it. Before the owner approves it, the releasing agent does this:

1. Lists the live sessions with `bellwether doctor`, which gives the adapter version and protocol of each one.

2. Tells the person which sessions run a protocol below the new floor, if the change breaks one. Only those fail their tool calls after the upgrade, and each recovers when it restarts.

3. After the install steps, starts a session from the new install, which hands the daemon over. It stops a child of a refused session that still has to report, and resumes it with `agent_spawn` and `resume`, which starts it on the new install.
