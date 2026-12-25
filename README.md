# followit


Follows a push until its outcome is known: it reports the GitHub Actions workflows of the last commit and, if the push publishes a version, when it shows up in npm. At the end it shows the badges of the README.


[![npm-version](https://img.shields.io/npm/v/followit.svg)](https://npmjs.org/package/followit)
[![downloads](https://img.shields.io/npm/dm/followit.svg)](https://npmjs.org/package/followit)
[![build](https://github.com/ari-dc-uba-ar/followit/actions/workflows/build-and-test.yml/badge.svg)](https://github.com/ari-dc-uba-ar/followit/actions/workflows/build-and-test.yml)
[![qa-control](https://github.com/ari-dc-uba-ar/followit/actions/workflows/qa-control.yml/badge.svg)](https://github.com/ari-dc-uba-ar/followit/actions/workflows/qa-control.yml)


language: ![English](https://raw.githubusercontent.com/codenautas/multilang/master/img/lang-en.png)
also available in:
[![Spanish](https://raw.githubusercontent.com/codenautas/multilang/master/img/lang-es.png)](LEEME.md)


## Installation

```sh
npm install -g followit
```

## Usage

In the package folder, after the push (or while it is being done):

```sh
followit
```

Follows the package of another folder:

```sh
followit ../other-package
```

Also reports the current step of each job:

```sh
followit --verbose
```

Output example:

```
followit v0.2.0
Siguiendo ari-dc-uba-ar/my-package — my-package@1.3.0, tag v1.3.0 (4f2c1a9)
10:15 build-and-test: https://github.com/ari-dc-uba-ar/my-package/actions/runs/123
10:15 build-and-test: corriendo — job "build / test (22.x)"..
10:16 build-and-test: terminó bien
10:16 publicado en npm: my-package@1.3.0
v1.3.0 publicada
cucardas:  npm  v1.3.0   build  passing   qa-control  passing
```

<details>
<summary>Details</summary>

### What it follows

1. **The push.** While there are unpushed commits, or the tag of the `package.json` version exists locally but not in `origin`, it reports `push pending` and queries nothing else. Meanwhile it reads the `package.json` again, in case the version changes.
2. **The GitHub Actions workflows** of the last pushed commit (and of the tag commit, if the push publishes a version). It reports the link of each run and, one line each, the status changes of each workflow; if none changed in a query, it appends a dot to the last line. If a workflow fails, it reports the job, the step and the error messages. If 2 minutes after the push GitHub shows no run for the commit, it reports so and considers it finished.
3. **The npm publication**, if the push publishes a version. If the version is already in npm, or the tag does not exist, it reports so and follows only the workflows. If the registry already received the version but does not list it yet, it reports `validando` (validating). It waits until the version shows up even if other workflows fail, unless `publish.yml` fails or has no run at all.
4. **At the end** it reports in one line how the publication went (published, could not be published or, if the push did not publish a version, which one is the last published and how long ago) and which workflows failed. Then it shows the badges of the README, with their colors if the output is a terminal. In a terminal, for 10 seconds it keeps checking whether they change and reports the ones that changed; any key stops it.

Queries are made every 5 seconds. After 20 minutes it stops waiting.

### Parameters

| parameter | meaning |
|---|---|
| `[dir]` | package folder (the one with the `package.json`); by default, the current folder |
| `--verbose` | also reports the current step of each job |
| `--lang <lang>` | language of the command line messages |
| `--help` | shows the help |
| `--version` | shows the version |

### GitHub token

It is optional. It is looked for, in this order, in the environment variables `GITHUB_TOKEN` and `GH_TOKEN`, and in `gh auth token` (if [GitHub CLI](https://cli.github.com/) is installed).

Without a token, the GitHub API allows 60 queries per hour: the workflows are queried up to 30 times, every 10 seconds, and the current job is not reported.

### Exit codes

| code | meaning |
|---|---|
| 0 | the workflows finished well and, if there was a pending publication, the version is in npm |
| 1 | some workflow finished without success (failure, cancelled, etc.) |
| 2 | the waiting time ran out, or the GitHub queries without a token, before knowing the result |
| 3 | configuration error (invalid `package.json`, repository not recognized, etc.) |

### Color

Failures are shown in red and warnings in yellow. Colors are used only if the output is a terminal and the [`NO_COLOR`](https://no-color.org) environment variable is not set.

</details>


## License

[MIT](LICENSE)
