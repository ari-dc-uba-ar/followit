// @ts-check
/*
 * Sigue un push: el estado de los workflows de GitHub Actions del último commit pusheado y, si el push
 * publica una versión (el tag de la versión del package.json todavía no está en npm), su publicación en npm.
 *
 * Este módulo no tiene efectos al importarse. La línea de comandos está en bin/followit-cli.js.
 *
 * Token de GitHub (opcional, se busca en este orden): GITHUB_TOKEN, GH_TOKEN, `gh auth token`.
 * Mientras falte pushear commits o el tag al remoto, se informa "push pending" y no se consulta nada más.
 * Después, npm se consulta en cada vuelta (cada 5 s) mientras se espere la publicación. Con token, GitHub también;
 * sin token la API de GitHub permite 60 consultas por hora, por eso se consulta hasta 30 veces, cada 10 s.
 */

import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const execFileAsync = promisify(execFile);

const TAG_PREFIX = 'v';
/** el workflow que publica la versión en npm */
const PUBLISH_WORKFLOW_FILE = 'publish.yml';
const GIT_REMOTE = 'origin';
/** npm se consulta en cada vuelta; con token, GitHub también */
const TICK_MS = 5000;
const GITHUB_FIRST_MS_WITHOUT_TOKEN = 5000;
const GITHUB_INTERVAL_MS_WITHOUT_TOKEN = 10000;
const GITHUB_MAX_QUERIES_WITHOUT_TOKEN = 30;
/** si pasado este tiempo desde el push GitHub no muestra ejecuciones para el commit, se da por hecho que no las hay */
const NO_RUNS_GRACE_MS = 2 * 60 * 1000;
const TIMEOUT_MS = 20 * 60 * 1000;

/** Resultado de followPush, usado también como código de salida del comando. */
export const EXIT_CODE = Object.freeze({
    success: 0,
    workflowFailed: 1,
    timeout: 2,
    configError: 3,
});

/** Qué significa cada resultado; el CLI lo usa para documentar los códigos de salida en su ayuda. */
/** @type {Readonly<Record<keyof typeof EXIT_CODE, string>>} */
export const EXIT_CODE_DESCRIPTION = Object.freeze({
    success: 'los workflows terminaron bien y, si había una publicación pendiente, la versión está en npm',
    workflowFailed: 'algún workflow terminó sin éxito (failure, cancelled, etc.)',
    timeout: 'se agotó el tiempo de espera, o las consultas a GitHub sin token, antes de saber el resultado',
    configError: 'error de configuración (package.json inválido, repositorio no reconocido, etc.)',
});

const NPM_NAME_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/** @typedef {{ name: string, version: string, owner: string, repo: string }} PackageInfo */
/** @typedef {'info' | 'warning' | 'error'} LogLevel */
/**
 * Recibe cada línea a informar. Las advertencias llegan con level 'warning' para que quien muestre
 * la salida pueda destacarlas (por ejemplo, con color); por omisión se informan como cualquier línea.
 * Las líneas de estado de cada consulta llegan con `time`, el momento de la consulta, para que quien muestre
 * la salida decida cómo presentarlo; las demás (encabezado, detalles) llegan sin `time`.
 * @typedef {(line: string, level?: LogLevel, time?: Date) => void} LogFunction
 */
/**
 * file: el nombre del archivo del workflow (por ejemplo, `publish.yml`).
 * @typedef {{ id: number, workflowId: number, name: string, file: string, status: string, conclusion: string | null, htmlUrl: string }} RunInfo
 */

/** @type {Record<string, string>} */
const STATUS_TEXT = {
    requested: 'solicitado',
    queued: 'en cola',
    pending: 'pendiente',
    waiting: 'esperando aprobación',
    in_progress: 'corriendo',
};

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} err
 * @returns {string}
 */
export function describeError(err) {
    return err instanceof Error ? err.message : String(err);
}

/**
 * @param {string} url
 * @returns {{ owner: string, repo: string } | null}
 */
export function parseGithubRepo(url) {
    const match = /^(?:github:)?([\w.-]+)\/([\w.-]+)$/.exec(url)
        ?? /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?(?:#.*)?$/.exec(url);
    if (match == null) return null;
    const [, owner, repo] = match;
    return { owner, repo };
}

/**
 * @param {string} dir
 * @returns {Promise<string>}
 */
async function readPackageJsonText(dir) {
    try {
        return await readFile(join(dir, 'package.json'), 'utf8');
    } catch (err) {
        if (isRecord(err) && err.code === 'ENOENT') {
            throw new Error(`No hay package.json en ${dir.replaceAll('\\', '/')}`);
        }
        throw err;
    }
}

/**
 * @param {string} dir
 * @returns {Promise<PackageInfo>}
 */
export async function readPackageInfo(dir) {
    /** @type {unknown} */
    const pkg = JSON.parse(await readPackageJsonText(dir));
    if (!isRecord(pkg)) throw new Error('package.json no contiene un objeto');
    const { name, version, repository } = pkg;
    if (typeof name !== 'string' || !NPM_NAME_PATTERN.test(name)) throw new Error('package.json: "name" ausente o inválido');
    if (typeof version !== 'string' || version === '') throw new Error('package.json: "version" ausente');
    /** @type {string | null} */
    const repositoryUrl = typeof repository === 'string' ? repository
        : isRecord(repository) && typeof repository.url === 'string' ? repository.url
        : null;
    if (repositoryUrl == null) throw new Error('package.json: falta "repository"');
    const githubRepo = parseGithubRepo(repositoryUrl);
    if (githubRepo == null) throw new Error(`package.json: "repository" no es de GitHub (${repositoryUrl})`);
    return { name, version, ...githubRepo };
}

/** @returns {Promise<string | null>} */
async function getGithubToken() {
    const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (fromEnv) return fromEnv;
    try {
        const { stdout } = await execFileAsync('gh', ['auth', 'token']);
        const token = stdout.trim();
        return token === '' ? null : token;
    } catch {
        return null;
    }
}

/**
 * @param {string} dir
 * @param {string[]} args
 * @returns {Promise<string | null>} la salida sin espacios al final, o null si git falla
 */
async function gitOutput(dir, args) {
    try {
        const { stdout } = await execFileAsync('git', args, { cwd: dir });
        return stdout.trim();
    } catch {
        return null;
    }
}

/**
 * @param {string} dir
 * @param {string} ref un tag, una rama o HEAD
 * @returns {Promise<string | null>} el hash del commit, o null si no existe
 */
async function getCommit(dir, ref) {
    const sha = await gitOutput(dir, ['rev-list', '-n', '1', ref, '--']);
    return sha != null && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/**
 * Indica si hay archivos versionados con cambios sin commitear (no cuenta los archivos nuevos sin agregar).
 * Si no se puede averiguar (por ejemplo, no es un repositorio git), no los da por existentes.
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
export async function hasUncommittedChanges(dir) {
    const status = await gitOutput(dir, ['status', '--porcelain', '--untracked-files=no']);
    return status != null && status !== '';
}

/**
 * Indica si falta pushear: commits de la rama actual que su upstream no tiene, o el tag que el remoto no tiene.
 * Si no se puede averiguar (sin upstream, sin remoto, sin red), no lo da por pendiente.
 * @param {string} dir
 * @param {string} tag
 * @returns {Promise<boolean>}
 */
export async function isPushPending(dir, tag) {
    const ahead = await gitOutput(dir, ['rev-list', '--count', '@{u}..HEAD']);
    if (ahead != null && Number.parseInt(ahead, 10) > 0) return true;
    const localTag = await gitOutput(dir, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
    if (localTag == null || localTag === '') return false;
    const remoteTag = await gitOutput(dir, ['ls-remote', '--tags', GIT_REMOTE, `refs/tags/${tag}`]);
    return remoteTag === '';
}

/**
 * @param {string} url
 * @param {string} accept
 * @returns {Promise<unknown | null>} null si el registry responde 404
 */
async function fetchRegistry(url, accept) {
    // la CDN del registry ignora "cache-control: no-cache" y responde copias de hasta 5 minutos;
    // un parámetro distinto en cada consulta obliga a pedirla al registry
    const res = await fetch(`${url}?t=${Date.now()}`, { headers: { accept } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`registry respondió ${res.status}`);
    /** @type {unknown} */
    const data = await res.json();
    return data;
}

/**
 * Estado de una versión en npm:
 * - published: figura en el documento del paquete, que es lo que usa `npm install`.
 * - validating: el registry ya tiene el documento de la versión, pero todavía no la lista
 *   (en npmjs.com figura como "Validating": la revisión automática no terminó).
 * - absent: el registry no la conoce.
 * @param {string} name
 * @param {string} version
 * @returns {Promise<'published' | 'validating' | 'absent'>}
 */
export async function getNpmVersionStatus(name, version) {
    const base = `https://registry.npmjs.org/${name.replace('/', '%2F')}`;
    const packument = await fetchRegistry(base, 'application/vnd.npm.install-v1+json');
    if (isRecord(packument) && isRecord(packument.versions) && version in packument.versions) return 'published';
    const versionDocument = await fetchRegistry(`${base}/${encodeURIComponent(version)}`, 'application/json');
    return versionDocument == null ? 'absent' : 'validating';
}

/**
 * La última versión publicada (la del dist-tag `latest`) y su fecha de publicación, según el documento completo
 * del paquete en el registry, o null si el paquete no tiene versiones publicadas.
 * @param {string} name
 * @returns {Promise<{ version: string, time: Date | null } | null>}
 */
export async function getLatestPublished(name) {
    const packument = await fetchRegistry(`https://registry.npmjs.org/${name.replace('/', '%2F')}`, 'application/json');
    if (!isRecord(packument) || !isRecord(packument['dist-tags'])) return null;
    const version = packument['dist-tags'].latest;
    if (typeof version !== 'string') return null;
    const time = isRecord(packument.time) ? packument.time[version] : undefined;
    return { version, time: typeof time === 'string' ? new Date(time) : null };
}

/**
 * @param {unknown} run
 * @returns {RunInfo | null}
 */
function parseRun(run) {
    if (!isRecord(run)) return null;
    const { id, workflow_id: workflowId, name, path, status, conclusion, html_url: htmlUrl } = run;
    if (typeof id !== 'number' || typeof workflowId !== 'number' || typeof status !== 'string' || typeof htmlUrl !== 'string') return null;
    const runName = typeof name === 'string' ? name : `workflow ${workflowId}`;
    return {
        id,
        workflowId,
        name: runName,
        file: typeof path === 'string' ? path.slice(path.lastIndexOf('/') + 1) : runName,
        status,
        conclusion: typeof conclusion === 'string' ? conclusion : null,
        htmlUrl,
    };
}

/**
 * Devuelve, para cada workflow que corrió sobre alguno de los commits indicados, su ejecución más reciente
 * (un workflow puede tener varias, por ejemplo si se volvió a ejecutar), ordenadas por nombre.
 * @param {PackageInfo} info
 * @param {string[]} shas
 * @param {string | null} token
 * @returns {Promise<RunInfo[]>}
 */
export async function getCommitRuns(info, shas, token) {
    /** @type {Map<number, RunInfo>} */
    const latestByWorkflow = new Map();
    for (const sha of shas) {
        const params = new URLSearchParams({ head_sha: sha, per_page: '100' });
        const data = await githubGet(info, `/actions/runs?${params}`, token);
        if (data == null) throw new Error(`no se encontró el repositorio ${info.owner}/${info.repo} en GitHub`);
        for (const rawRun of recordArray(data, 'workflow_runs')) {
            const run = parseRun(rawRun);
            // GitHub las devuelve de la más reciente a la más antigua
            if (run != null && !latestByWorkflow.has(run.workflowId)) latestByWorkflow.set(run.workflowId, run);
        }
    }
    return [...latestByWorkflow.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * @param {PackageInfo} info
 * @param {string} path ruta dentro del repositorio, empezando con /
 * @param {string | null} token
 * @returns {Promise<unknown | null>} null si GitHub responde 404
 */
async function githubGet(info, path, token) {
    const url = `https://api.github.com/repos/${encodeURIComponent(info.owner)}/${encodeURIComponent(info.repo)}${path}`;
    /** @type {Record<string, string>} */
    const headers = {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'followit',
    };
    if (token != null) headers.authorization = `Bearer ${token}`;
    const res = await fetch(url, { headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub respondió ${res.status}`);
    /** @type {unknown} */
    const data = await res.json();
    return data;
}

/**
 * Devuelve el arreglo `data[key]`, o lanza un error si la respuesta no tiene esa forma.
 * @param {unknown} data
 * @param {string} key
 * @returns {unknown[]}
 */
function recordArray(data, key) {
    if (!isRecord(data)) throw new Error('respuesta inesperada de GitHub');
    /** @type {unknown} */
    const value = data[key];
    if (!Array.isArray(value)) throw new Error('respuesta inesperada de GitHub');
    /** @type {unknown[]} */
    const items = value;
    return items;
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>[]}
 */
function onlyRecords(value) {
    return Array.isArray(value) ? value.filter(isRecord) : [];
}

const ACTIVE_JOB_STATUSES = ['in_progress'];
const WAITING_JOB_STATUSES = ['queued', 'waiting', 'pending', 'requested'];

/**
 * Describe en qué está una ejecución que no terminó: el job que está corriendo (y, con `withStep`, su paso en curso),
 * o, si ninguno corre, el job que espera runner. Devuelve null si no hay nada que agregar.
 * @param {PackageInfo} info
 * @param {number} runId
 * @param {string | null} token
 * @param {boolean} withStep
 * @returns {Promise<string | null>}
 */
export async function getRunProgress(info, runId, token, withStep) {
    const jobs = onlyRecords(recordArray(await githubGet(info, `/actions/runs/${runId}/jobs?per_page=100`, token), 'jobs'));
    const running = jobs.find((job) => typeof job.status === 'string' && ACTIVE_JOB_STATUSES.includes(job.status));
    if (running != null) {
        const step = !withStep ? undefined : onlyRecords(running.steps)
            .find((candidate) => typeof candidate.status === 'string' && ACTIVE_JOB_STATUSES.includes(candidate.status));
        return `job "${jobName(running)}"` + (step != null && typeof step.name === 'string' ? `, paso "${step.name}"` : '');
    }
    const waiting = jobs.find((job) => typeof job.status === 'string' && WAITING_JOB_STATUSES.includes(job.status));
    return waiting != null ? `job "${jobName(waiting)}" esperando runner` : null;
}

/**
 * @param {Record<string, unknown>} job
 * @returns {string}
 */
function jobName(job) {
    return typeof job.name === 'string' ? job.name : 'sin nombre';
}

const FAILED_CONCLUSIONS = ['failure', 'timed_out', 'cancelled', 'startup_failure'];
/** conclusiones de una ejecución terminada que no son un fallo */
const OK_CONCLUSIONS = ['success', 'skipped', 'neutral'];
const MAX_ANNOTATIONS_PER_JOB = 5;

/**
 * Describe por qué falló una ejecución: cada job fallido con sus pasos fallidos,
 * y los mensajes de error que GitHub dejó como anotaciones de ese job.
 * @param {PackageInfo} info
 * @param {number} runId
 * @param {string | null} token
 * @returns {Promise<string[]>} una línea por dato
 */
export async function getRunFailureDetails(info, runId, token) {
    /** @type {string[]} */
    const lines = [];
    const jobs = await githubGet(info, `/actions/runs/${runId}/jobs?per_page=100`, token);
    for (const job of onlyRecords(recordArray(jobs, 'jobs'))) {
        if (typeof job.conclusion !== 'string' || !FAILED_CONCLUSIONS.includes(job.conclusion)) continue;
        const failedSteps = onlyRecords(job.steps)
            .filter((step) => typeof step.conclusion === 'string' && FAILED_CONCLUSIONS.includes(step.conclusion))
            .map((step) => (typeof step.name === 'string' ? `"${step.name}"` : 'sin nombre'));
        lines.push(`job "${jobName(job)}": ${job.conclusion}`
            + (failedSteps.length > 0 ? `, paso ${failedSteps.join(', ')}` : ''));
        if (typeof job.id !== 'number') continue;
        const annotations = await githubGet(info, `/check-runs/${job.id}/annotations`, token);
        onlyRecords(annotations)
            .filter((annotation) => annotation.annotation_level === 'failure' && typeof annotation.message === 'string')
            .slice(0, MAX_ANNOTATIONS_PER_JOB)
            .forEach((annotation) => { lines.push(`error: ${String(annotation.message).trim()}`); });
    }
    return lines;
}

/**
 * @param {RunInfo} run
 * @returns {string}
 */
function describeRun(run) {
    if (run.status !== 'completed') return STATUS_TEXT[run.status] ?? run.status;
    if (run.conclusion === 'success') return 'terminó bien';
    return `terminó: ${run.conclusion ?? 'sin conclusión'}`;
}

/**
 * @param {RunInfo} run
 * @returns {boolean}
 */
function runFailed(run) {
    return run.status === 'completed' && !OK_CONCLUSIONS.includes(run.conclusion ?? '');
}

/**
 * @typedef {{
 *   info: PackageInfo,
 *   dir: string,
 *   log: LogFunction,
 *   verbose: boolean,
 *   tag: string,
 *   sha: string | null,
 *   uncommitted: boolean,
 *   token: string | null,
 *   githubFirstTick: number,
 *   githubEveryTicks: number,
 *   githubMaxQueries: number | null,
 *   start: number,
 *   shownRunUrls: Set<string>,
 *   reportedFailures: Set<number>,
 *   reportedStatus: Map<string, string>,
 *   lastStatusLine: string | null,
 *   statusChecks: number,
 *   statusLines: number,
 *   githubQueries: number,
 *   pushedAtTick: number | null,
 *   pushedAt: number | null,
 *   headSha: string | null,
 *   publishExpected: boolean,
 *   publishFailed: boolean,
 *   npmPublished: boolean,
 *   failedWorkflows: string[],
 *   runsDone: boolean,
 *   runsFailed: boolean,
 *   runsUnknown: boolean,
 * }} WatchState
 * reportedStatus: lo último que se informó de cada workflow (y de npm), por nombre.
 * statusChecks, statusLines: cuántos estados se consultaron y cuántos se informaron (cambiaron), para saber si en una
 * vuelta del ciclo no cambió ninguno.
 * headSha: el último commit pusheado, cuyos workflows se siguen.
 * publishExpected: si el push publica una versión (el tag existe y la versión todavía no está en npm).
 * publishFailed: el workflow que publica falló, o terminaron los demás y no hubo ninguna ejecución de él.
 * failedWorkflows: los archivos de los workflows que fallaron.
 * runsUnknown: sin token se agotaron las consultas a GitHub antes de que terminaran los workflows.
 */

/**
 * @param {string} dir
 * @param {LogFunction} log
 * @param {boolean} verbose
 * @returns {Promise<WatchState>}
 */
async function prepareWatch(dir, log, verbose) {
    const info = await readPackageInfo(dir);
    const tag = `${TAG_PREFIX}${info.version}`;
    const token = await getGithubToken();
    const sha = await getCommit(dir, tag);
    const uncommitted = await hasUncommittedChanges(dir);
    return {
        info,
        dir,
        log,
        verbose,
        tag,
        sha,
        uncommitted,
        token,
        githubFirstTick: token != null ? 0 : GITHUB_FIRST_MS_WITHOUT_TOKEN / TICK_MS,
        githubEveryTicks: token != null ? 1 : GITHUB_INTERVAL_MS_WITHOUT_TOKEN / TICK_MS,
        githubMaxQueries: token != null ? null : GITHUB_MAX_QUERIES_WITHOUT_TOKEN,
        start: Date.now(),
        shownRunUrls: new Set(),
        reportedFailures: new Set(),
        reportedStatus: new Map(),
        lastStatusLine: null,
        statusChecks: 0,
        statusLines: 0,
        githubQueries: 0,
        pushedAtTick: null,
        pushedAt: null,
        headSha: null,
        publishExpected: false,
        publishFailed: false,
        npmPublished: false,
        failedWorkflows: [],
        runsDone: false,
        runsFailed: false,
        runsUnknown: false,
    };
}

/**
 * @param {WatchState} state
 * @returns {void}
 */
function printHeader(state) {
    const { info, tag, sha, uncommitted, token, log } = state;
    log(`Siguiendo ${info.owner}/${info.repo} — ${info.name}@${info.version}, tag ${tag}`
        + (sha != null ? ` (${sha.slice(0, 7)})` : ' (tag no encontrado localmente)'));
    if (uncommitted) log(`uncommitted: hay cambios sin commitear (no forman parte de ${tag})`, 'warning');
    if (token == null) {
        log(`Sin token de GitHub: las GitHub Actions se consultan hasta ${GITHUB_MAX_QUERIES_WITHOUT_TOKEN} veces, `
            + `cada ${GITHUB_INTERVAL_MS_WITHOUT_TOKEN / 1000} s a partir de los ${GITHUB_FIRST_MS_WITHOUT_TOKEN / 1000} s de terminado el push.`
            + ' Para más detalle, definí GITHUB_TOKEN o usá `gh auth login`.', 'warning');
    }
}

/** @type {Record<'published' | 'validating' | 'absent', string>} */
const NPM_STATUS_TEXT = {
    published: 'publicado',
    validating: 'validando (revisión automática de npm)',
    absent: 'no publicado',
};

/**
 * @param {PackageInfo} info
 * @returns {Promise<{ status: 'published' | 'validating' | 'absent' | 'error', text: string }>}
 */
async function checkNpm(info) {
    try {
        const status = await getNpmVersionStatus(info.name, info.version);
        return { status, text: NPM_STATUS_TEXT[status] };
    } catch (err) {
        return { status: 'error', text: `error (${describeError(err)})` };
    }
}

/**
 * Al confirmarse el push: toma el último commit pusheado y decide si el push publica una versión.
 * No la publica si la versión ya está en npm o si su tag no existe; en ese caso lo informa y solo se siguen los workflows.
 * @param {WatchState} state
 * @param {Date} now
 * @returns {Promise<void>}
 */
async function startFollowing(state, now) {
    state.headSha = await getCommit(state.dir, 'HEAD');
    const { name, version } = state.info;
    if (state.sha == null) {
        state.log(`sin publicación pendiente: el tag ${state.tag} no existe`, 'info', now);
        return;
    }
    const npm = await checkNpm(state.info);
    if (npm.status === 'published') {
        state.log(`sin publicación pendiente: ${name}@${version} ya está en npm`, 'info', now);
        return;
    }
    state.publishExpected = true;
}

/**
 * Commits cuyos workflows se siguen: el último pusheado y, si hay una publicación pendiente, el del tag.
 * @param {WatchState} state
 * @returns {string[]}
 */
function followedCommits(state) {
    /** @type {Set<string>} */
    const shas = new Set();
    if (state.headSha != null) shas.add(state.headSha);
    if (state.publishExpected && state.sha != null) shas.add(state.sha);
    return [...shas];
}

/**
 * @param {WatchState} state
 * @param {number} tick
 * @returns {boolean}
 */
function shouldQueryGithub(state, tick) {
    if (state.runsDone || state.runsUnknown) return false;
    if (state.pushedAtTick == null) return false;
    const queriesLeft = state.githubMaxQueries == null || state.githubQueries < state.githubMaxQueries;
    const sinceFirst = tick - state.pushedAtTick - state.githubFirstTick;
    return sinceFirst >= 0 && sinceFirst % state.githubEveryTicks === 0 && queriesLeft;
}

/**
 * Informa el estado de un workflow (o de npm) en su propio renglón, solo si cambió desde lo último que se informó de él.
 * @param {WatchState} state
 * @param {string} name
 * @param {string} text
 * @param {Date} now
 * @param {LogLevel} [level]
 * @returns {void}
 */
function reportStatus(state, name, text, now, level = 'info') {
    state.statusChecks++;
    if (state.reportedStatus.get(name) === text) return;
    state.reportedStatus.set(name, text);
    state.lastStatusLine = `${name}: ${text}`;
    state.statusLines++;
    state.log(state.lastStatusLine, level, now);
}

/**
 * Consulta los workflows de los commits seguidos. Informa el enlace de cada ejecución nueva, el estado de cada una
 * que cambió y el detalle de cada una que falla, y devuelve si terminaron, los workflows que fallaron
 * y si falló la publicación (falló el workflow que publica, o terminaron todos y no hubo ninguna ejecución de él).
 * @param {WatchState} state
 * @param {Date} now
 * @returns {Promise<{ done: boolean, failedWorkflows: string[], publishFailed: boolean }>}
 */
async function checkActions(state, now) {
    state.githubQueries++;
    /** @type {RunInfo[]} */
    let runs;
    try {
        runs = await getCommitRuns(state.info, followedCommits(state), state.token);
    } catch (err) {
        reportStatus(state, 'actions', `error (${describeError(err)})`, now);
        return { done: false, failedWorkflows: [], publishFailed: false };
    }
    if (runs.length === 0) {
        const done = state.pushedAt != null && Date.now() - state.pushedAt > NO_RUNS_GRACE_MS;
        reportStatus(state, 'actions', done ? 'no hay ejecuciones para este commit' : 'todavía sin ejecuciones', now);
        return { done, failedWorkflows: [], publishFailed: done };
    }
    for (const run of runs) {
        if (!state.shownRunUrls.has(run.htmlUrl)) {
            state.log(`${run.name}: ${run.htmlUrl}`, 'info', now);
            state.shownRunUrls.add(run.htmlUrl);
        }
        const progress = run.status === 'completed' ? null : await describeProgress(state, run);
        const level = runFailed(run) ? 'error' : 'info';
        reportStatus(state, run.name, describeRun(run) + (progress != null ? ` — ${progress}` : ''), now, level);
        if (runFailed(run) && !state.reportedFailures.has(run.id)) {
            state.reportedFailures.add(run.id);
            (await describeFailure(state, run)).forEach((detail) => { state.log(`      ${detail}`, 'error'); });
        }
    }
    const done = runs.every((run) => run.status === 'completed');
    const publishRun = runs.find((run) => run.file === PUBLISH_WORKFLOW_FILE);
    return {
        done,
        failedWorkflows: runs.filter(runFailed).map((run) => run.file),
        publishFailed: publishRun != null ? runFailed(publishRun) : done,
    };
}

/**
 * Job y paso en curso. Solo con token: sin token las consultas a GitHub son pocas y se reservan para el estado.
 * Si no se puede obtener, devuelve null y se informa solo el estado de la ejecución.
 * @param {WatchState} state
 * @param {RunInfo} run
 * @returns {Promise<string | null>}
 */
async function describeProgress(state, run) {
    if (state.token == null) return null;
    try {
        return await getRunProgress(state.info, run.id, state.token, state.verbose);
    } catch {
        return null;
    }
}

/**
 * @param {WatchState} state
 * @param {RunInfo} run
 * @returns {Promise<string[]>}
 */
async function describeFailure(state, run) {
    /** @type {string[]} */
    let details;
    try {
        details = await getRunFailureDetails(state.info, run.id, state.token);
    } catch (err) {
        details = [`no se pudo obtener el detalle (${describeError(err)})`];
    }
    return [...details, `ver: ${run.htmlUrl}`];
}

/**
 * Ejecuta una vuelta del ciclo e informa, en un renglón cada uno, los estados que cambiaron; si no cambió ninguno,
 * agrega un punto al último renglón informado.
 * Mientras los workflows no terminaron, que npm todavía no tiene la versión se sobrentiende: el estado de npm
 * se informa solo si es otro (validando, error) o si los workflows ya terminaron.
 * Devuelve el código de salida si hay que terminar, o null para seguir.
 * @param {WatchState} state
 * @param {number} tick
 * @returns {Promise<number | null>}
 */
// eslint-disable-next-line complexity
async function watchTick(state, tick) {
    const now = new Date();
    if (state.pushedAtTick == null) {
        await refreshVersion(state, now);
        if (await isPushPending(state.dir, state.tag)) {
            state.log('push pending', 'info', now);
            return checkTimeout(state);
        }
        state.pushedAtTick = tick;
        state.pushedAt = Date.now();
        await startFollowing(state, now);
    }
    const statusChecks = state.statusChecks;
    const statusLines = state.statusLines;
    if (state.publishExpected && !state.npmPublished) {
        const npm = await checkNpm(state.info);
        if (npm.status === 'published') {
            state.npmPublished = true;
            state.log(`publicado en npm: ${state.info.name}@${state.info.version}`, 'info', now);
        } else if (npm.status !== 'absent' || state.runsDone || state.runsUnknown) {
            reportStatus(state, 'npm', npm.text, now);
        }
    }
    if (shouldQueryGithub(state, tick)) {
        const actions = await checkActions(state, now);
        state.runsDone = actions.done;
        state.runsFailed = actions.failedWorkflows.length > 0;
        state.failedWorkflows = actions.failedWorkflows;
        state.publishFailed = actions.publishFailed;
    }
    if (state.statusChecks > statusChecks && state.statusLines === statusLines && state.lastStatusLine != null) {
        state.log(state.lastStatusLine, 'info', now);
    }
    if (!state.runsDone && !state.runsUnknown && state.githubMaxQueries != null && state.githubQueries >= state.githubMaxQueries) {
        state.runsUnknown = true;
        state.log(`sin token: se hicieron las ${state.githubMaxQueries} consultas a GitHub y los workflows todavía no terminaron`, 'warning', now);
    }
    return finalResult(state) ?? checkTimeout(state);
}

/**
 * @param {WatchState} state
 * @returns {number | null} el código de salida si ya se sabe el resultado, o null para seguir
 */
function finalResult(state) {
    const waitingNpm = state.publishExpected && !state.npmPublished && !state.publishFailed;
    if (waitingNpm) return null;
    if (state.runsDone) return state.runsFailed ? EXIT_CODE.workflowFailed : EXIT_CODE.success;
    if (state.runsUnknown) return EXIT_CODE.timeout;
    return null;
}

/**
 * Mientras falta el push, la versión puede cambiar (por ejemplo, con un `npm version` hecho durante la espera):
 * vuelve a leer el package.json y, si cambió, pasa a esperar la versión nueva.
 * Si el package.json no se puede leer en este momento (por ejemplo, se está escribiendo), sigue con la anterior.
 * @param {WatchState} state
 * @param {Date} now
 * @returns {Promise<void>}
 */
async function refreshVersion(state, now) {
    /** @type {PackageInfo} */
    let info;
    try {
        info = await readPackageInfo(state.dir);
    } catch {
        return;
    }
    if (info.name === state.info.name && info.version === state.info.version) return;
    state.info = info;
    state.tag = `${TAG_PREFIX}${info.version}`;
    state.sha = await getCommit(state.dir, state.tag);
    state.log(`versión cambiada: ahora sigue ${info.name}@${info.version}, tag ${state.tag}`
        + (state.sha != null ? ` (${state.sha.slice(0, 7)})` : ' (tag no encontrado localmente)'), 'info', now);
}

/**
 * @param {WatchState} state
 * @returns {number | null} EXIT_CODE.timeout si se agotó el tiempo de espera, o null para seguir
 */
function checkTimeout(state) {
    if (Date.now() - state.start <= TIMEOUT_MS) return null;
    state.log(`Se agotó el tiempo de espera (${TIMEOUT_MS / 60000} min).`);
    return EXIT_CODE.timeout;
}

/**
 * @typedef {{
 *   dir: string,
 *   log: LogFunction,
 *   verbose?: boolean,
 * }} FollowOptions
 * dir: carpeta del paquete (la que tiene el package.json); log: recibe cada línea a informar;
 * verbose: informa también el paso en curso de cada job (por omisión, solo el job).
 */

/**
 * Lo que se sabe al terminar de seguir el push. publication:
 * - published: el push publicaba la versión y ya está en npm.
 * - failed: el push publicaba la versión, pero falló el workflow que publica o no hubo ninguna ejecución de él.
 * - pending: el push publicaba la versión, pero se dejó de esperar antes de que apareciera en npm.
 * - notExpected: el push no publicaba una versión (ya estaba en npm o no tiene tag), o no se llegó a confirmar el push.
 * @typedef {{
 *   code: number,
 *   name: string,
 *   version: string,
 *   publication: 'published' | 'failed' | 'pending' | 'notExpected',
 *   failedWorkflows: string[],
 * }} FollowResult
 */

/**
 * @param {WatchState} state
 * @param {number} code
 * @returns {FollowResult}
 */
function followResult(state, code) {
    const { name, version } = state.info;
    const publication = !state.publishExpected ? 'notExpected'
        : state.npmPublished ? 'published'
            : state.publishFailed ? 'failed' : 'pending';
    return { code, name, version, publication, failedWorkflows: state.failedWorkflows };
}

/**
 * Sigue el push de la carpeta `options.dir` hasta que terminan los workflows del último commit y, si el push publica
 * una versión, hasta que está en npm o falla el workflow que la publica; informa una línea por cada consulta (cada 5 s).
 * El código del resultado es EXIT_CODE.success, EXIT_CODE.workflowFailed o EXIT_CODE.timeout.
 * Si el package.json no es válido o el repositorio no es de GitHub, lanza un error.
 * @param {FollowOptions} options
 * @returns {Promise<FollowResult>}
 */
export async function followPush(options) {
    const state = await prepareWatch(resolve(options.dir), options.log, options.verbose ?? false);
    printHeader(state);
    for (let tick = 0; ; tick++) {
        const tickStart = Date.now();
        const exitCode = await watchTick(state, tick);
        if (exitCode != null) return followResult(state, exitCode);
        await sleep(Math.max(0, TICK_MS - (Date.now() - tickStart)));
    }
}

/** @typedef {{ alt: string, url: string }} Badge */
/**
 * Lo que muestra una cucarda: su texto en dos partes y el color de fondo de cada una (`#rrggbb`).
 * Si el SVG tiene un solo texto, `message` es null.
 * @typedef {{ label: string, message: string | null, labelColor: string | null, color: string | null }} BadgeImage
 */

/** Imágenes de Markdown `![alt](url)` y etiquetas HTML `<img src="url" alt="alt">` del README. */
const MARKDOWN_IMAGE = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
const HTML_IMAGE = /<img\b[^>]*>/gi;

/**
 * Las cucardas del README.md de la carpeta: sus imágenes con dirección http(s), en el orden en que aparecen.
 * Si no hay README.md, no hay cucardas.
 * @param {string} dir
 * @returns {Promise<Badge[]>}
 */
export async function readReadmeBadges(dir) {
    /** @type {string} */
    let readme;
    try {
        readme = await readFile(join(dir, 'README.md'), 'utf8');
    } catch (err) {
        if (isRecord(err) && err.code === 'ENOENT') return [];
        throw err;
    }
    /** @type {{ index: number, badge: Badge }[]} */
    const found = [];
    for (const match of readme.matchAll(MARKDOWN_IMAGE)) {
        found.push({ index: match.index, badge: { alt: match[1], url: match[2] } });
    }
    for (const match of readme.matchAll(HTML_IMAGE)) {
        const src = /\bsrc="(https?:\/\/[^"]+)"/i.exec(match[0]);
        const alt = /\balt="([^"]*)"/i.exec(match[0]);
        if (src != null) found.push({ index: match.index, badge: { alt: alt?.[1] ?? '', url: src[1] } });
    }
    return found.sort((a, b) => a.index - b.index).map((item) => item.badge);
}

/** Colores que en las cucardas son del texto, su sombra o el recorte de los bordes, no del fondo. */
const NON_BACKGROUND_COLORS = ['#fff', '#ffffff', '#010101', '#000', '#000000', '#bbb', '#bbbbbb', '#ccc', '#cccccc'];

/**
 * @param {string} color `#rgb` o `#rrggbb`
 * @returns {string} `#rrggbb` en minúsculas
 */
function normalizeColor(color) {
    const hex = color.slice(1).toLowerCase();
    return '#' + (hex.length === 3 ? hex.split('').map((digit) => digit + digit).join('') : hex);
}

/**
 * Interpreta el SVG de una cucarda. El texto sale del `aria-label` o del `<title>` ("etiqueta: valor" en shields.io,
 * "etiqueta - valor" en GitHub Actions), o si no de los `<text>`; los colores de fondo son los colores de relleno
 * (`fill` y `stop-color`) que no son del texto: el primero es el de la etiqueta y el último antes del texto del valor
 * es el del valor (después puede haber otros dibujos, como el logo de GitHub).
 * @param {string} svg
 * @param {string} alt el texto alternativo de la imagen en el README, si el SVG no tiene texto
 * @returns {BadgeImage}
 */
// eslint-disable-next-line complexity
export function parseBadgeSvg(svg, alt) {
    const title = /\baria-label="([^"]+)"/.exec(svg)?.[1] ?? /<title>([^<]+)<\/title>/.exec(svg)?.[1] ?? null;
    const split = title == null ? null : /^(.+?)(?:: | - )(.+)$/.exec(title);
    /** @type {string[]} */
    const texts = [];
    for (const match of svg.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)) {
        const text = match[1].trim();
        if (text !== '' && !texts.includes(text)) texts.push(text);
    }
    const label = split?.[1] ?? texts[0] ?? alt;
    const message = split?.[2] ?? (texts.length > 1 ? texts[texts.length - 1] : title);
    const messageStart = message == null ? -1 : svg.indexOf(`>${message}<`);
    const backgrounds = messageStart === -1 ? svg : svg.slice(0, messageStart);
    /** @type {string[]} */
    const colors = [];
    for (const match of backgrounds.matchAll(/\b(?:fill|stop-color)="(#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?)"/g)) {
        const color = normalizeColor(match[1]);
        if (!NON_BACKGROUND_COLORS.includes(color)) colors.push(color);
    }
    return { label, message, labelColor: colors[0] ?? null, color: colors.length > 1 ? colors[colors.length - 1] : null };
}

/**
 * Pide la imagen de una cucarda. Los servicios de cucardas guardan copias por unos minutos; un parámetro distinto
 * en cada pedido evita al menos la copia del navegador o de la CDN que no lo tenga en cuenta.
 * @param {Badge} badge
 * @returns {Promise<BadgeImage | null>} `null` si la imagen no es SVG: no es una cucarda (por ejemplo una bandera)
 */
export async function fetchBadge(badge) {
    const url = new URL(badge.url);
    url.searchParams.set('t', String(Date.now()));
    const res = await fetch(url, { headers: { 'user-agent': 'followit' } });
    if (!res.ok) throw new Error(`${url.host} respondió ${res.status}`);
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('svg')) return null;
    return parseBadgeSvg(await res.text(), badge.alt);
}
