#!/usr/bin/env node
// @ts-check

import { setTimeout as sleep } from 'node:timers/promises';
import { cli, parseCommandLine, runMain } from 'commendatore';
import {
    followPush, getLatestPublished, readReadmeBadges, fetchBadge, describeError, EXIT_CODE, EXIT_CODE_DESCRIPTION,
} from '../lib/followit.js';

/** @typedef {import('../lib/followit.js').LogLevel} LogLevel */
/** @typedef {import('../lib/followit.js').FollowOptions} FollowOptions */
/** @typedef {import('../lib/followit.js').FollowResult} FollowResult */
/** @typedef {import('../lib/followit.js').Badge} Badge */
/** @typedef {import('../lib/followit.js').BadgeImage} BadgeImage */
/** @typedef {import('commendatore').ExitCode} ExitCode */

/** Secuencias ANSI para escribir en rojo, en amarillo, en blanco, volver al color normal y borrar la línea actual. */
const ANSI_RED = '\u001b[31m';
const ANSI_YELLOW = '\u001b[33m';
const ANSI_WHITE = '\u001b[97m';
const ANSI_RESET = '\u001b[0m';
const ANSI_CLEAR_LINE = '\r\u001b[2K';

/** Espera antes de mostrar las cucardas, cuánto tiempo se siguen revisando y cada cuánto. */
const BADGES_FIRST_WAIT_MS = 1000;
const BADGES_CHECK_MS = 10000;
const BADGES_INTERVAL_MS = 2000;

/** Unidades para decir hace cuánto se publicó, de mayor a menor (el mes de 30 días y el año de 365). */
const AGE_UNITS = [
    { ms: 365 * 24 * 60 * 60 * 1000, singular: 'año', plural: 'años' },
    { ms: 30 * 24 * 60 * 60 * 1000, singular: 'mes', plural: 'meses' },
    { ms: 24 * 60 * 60 * 1000, singular: 'día', plural: 'días' },
    { ms: 60 * 60 * 1000, singular: 'hora', plural: 'horas' },
    { ms: 60 * 1000, singular: 'minuto', plural: 'minutos' },
    { ms: 1000, singular: 'segundo', plural: 'segundos' },
];

/** Solo se usa color si la salida es una terminal y no se pidió lo contrario con NO_COLOR (https://no-color.org). */
const useColor = process.stdout.isTTY === true && !process.env.NO_COLOR;

/**
 * @param {string} line
 * @param {LogLevel} level
 * @returns {string}
 */
function colored(line, level) {
    if (!useColor || level === 'info') return line;
    return `${level === 'error' ? ANSI_RED : ANSI_YELLOW}${line}${ANSI_RESET}`;
}

/**
 * @param {Date} time
 * @returns {string} la hora local como HH:MM
 */
function formatTime(time) {
    return `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
}

/**
 * Escribe la salida. Las líneas de estado (las que llegan con hora) empiezan con la hora en que apareció
 * ese mensaje; si el mensaje siguiente es el mismo, en lugar de repetirlo se agrega un punto a esa línea.
 * `close` termina la línea que haya quedado abierta.
 * @param {(text: string) => void} write
 * @returns {{ log: import('../lib/followit.js').LogFunction, close: () => void }}
 */
export function createOutput(write) {
    /** el mensaje de la línea de estado abierta (a la que se le agregan puntos), o null si no hay una */
    /** @type {string | null} */
    let openLine = null;
    function close() {
        if (openLine != null) write('\n');
        openLine = null;
    }
    /**
     * @param {string} line
     * @param {LogLevel} [level]
     * @param {Date} [time]
     */
    function log(line, level = 'info', time = undefined) {
        if (time == null) {
            close();
            write(colored(line, level) + '\n');
        } else if (line === openLine) {
            write('.');
        } else {
            close();
            write(colored(`${formatTime(time)} ${line}`, level));
            openLine = line;
        }
    }
    return { log, close };
}

/**
 * @param {string} name
 * @returns {name is keyof typeof EXIT_CODE}
 */
function isExitCodeName(name) {
    return Object.hasOwn(EXIT_CODE, name);
}

/** @type {ExitCode[]} */
const EXIT_CODES = Object.keys(EXIT_CODE).filter(isExitCodeName)
    .map((name) => ({ code: EXIT_CODE[name], description: EXIT_CODE_DESCRIPTION[name] }));

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
    return parseCommandLine({
        moduleUrl: import.meta.url,
        description: 'Sigue el push de [dir] (por omisión, la carpeta actual): informa el push pendiente, los workflows de GitHub Actions\n'
            + 'del último commit y, si el push publica la versión del package.json, su estado en npm. Al terminar muestra las cucardas del README.',
        examples: ['followit', 'followit ../otro-paquete'],
        exitCodes: EXIT_CODES,
        argv,
    }, (base, args) => cli({
        ...base,
        parameters: ['[dir]'],
        flags: {
            ...base.flags,
            verbose: { type: Boolean, description: 'Informa también el paso en curso de cada job' },
        },
    }, undefined, args)).parsed;
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>}
 */
export async function main(argv) {
    const parsed = parseArgs(argv);
    const output = createOutput((text) => { process.stdout.write(text); });
    /** @type {FollowOptions} */
    const options = {
        dir: parsed._.dir ?? '.',
        log: output.log,
        verbose: parsed.flags.verbose === true,
    };
    /** @type {FollowResult} */
    let result;
    try {
        result = await followPush(options);
    } catch (err) {
        output.close();
        console.error(describeError(err));
        return EXIT_CODE.configError;
    } finally {
        output.close();
    }
    await showSummary(result);
    await showBadges(options.dir);
    return result.code;
}

/**
 * Hace cuánto pasó algo, en la unidad más grande en la que redondea a 2 o más (89 s son "89 segundos";
 * 91 s, "2 minutos").
 * @param {number} ms
 * @returns {string}
 */
export function formatAge(ms) {
    const elapsed = Math.max(0, ms);
    const unit = AGE_UNITS.find((candidate) => Math.round(elapsed / candidate.ms) >= 2) ?? AGE_UNITS[AGE_UNITS.length - 1];
    const amount = Math.round(elapsed / unit.ms);
    return `hace ${amount} ${amount === 1 ? unit.singular : unit.plural}`;
}

/**
 * Cómo quedó la publicación cuando el push no publicaba una versión: la última versión publicada y hace cuánto.
 * @param {string} name
 * @returns {Promise<string>}
 */
async function describeLatestPublished(name) {
    try {
        const latest = await getLatestPublished(name);
        if (latest == null) return 'sin versiones publicadas en npm';
        return `última publicada: v${latest.version}` + (latest.time != null ? ` ${formatAge(Date.now() - latest.time.getTime())}` : '');
    } catch (err) {
        return colored(`no se pudo consultar npm: ${describeError(err)}`, 'warning');
    }
}

/**
 * Informa en un renglón cómo quedó la publicación y qué workflows fallaron.
 * @param {FollowResult} result
 * @returns {Promise<void>}
 */
async function showSummary(result) {
    const publication = result.publication === 'published' ? `v${result.version} publicada`
        : result.publication === 'failed' ? colored(`v${result.version} no se pudo publicar`, 'error')
            : result.publication === 'pending' ? colored(`v${result.version} todavía no publicada`, 'warning')
                : await describeLatestPublished(result.name);
    const failed = result.failedWorkflows.length > 0 ? colored(` — GA fallidos: ${result.failedWorkflows.join(' ')}`, 'error') : '';
    process.stdout.write(`${publication}${failed}\n`);
}

/**
 * @param {string} color `#rrggbb`
 * @returns {string} la secuencia ANSI para ese color de fondo
 */
function background(color) {
    const value = Number.parseInt(color.slice(1), 16);
    return `\u001b[48;2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}m`;
}

/**
 * Dibuja una cucarda en la terminal: la etiqueta y el valor con sus colores de fondo, o entre corchetes sin color.
 * @param {BadgeImage} image
 * @returns {string}
 */
export function renderBadge(image) {
    if (image.message == null) return `[${image.label}]`;
    if (!useColor || image.labelColor == null || image.color == null) return `[${image.label} | ${image.message}]`;
    return `${background(image.labelColor)}${ANSI_WHITE} ${image.label} ${background(image.color)} ${image.message} ${ANSI_RESET}`;
}

/**
 * @param {Badge} badge
 * @returns {Promise<string | null>} la cucarda dibujada, `null` si la imagen no es una cucarda,
 * o su texto alternativo con el error si no se pudo obtener
 */
async function renderFetchedBadge(badge) {
    try {
        const image = await fetchBadge(badge);
        return image == null ? null : renderBadge(image);
    } catch (err) {
        return colored(`[${badge.alt}: error (${describeError(err)})]`, 'warning');
    }
}

/**
 * Espera una tecla si la entrada es una terminal; si no, nunca termina por sí sola.
 * @returns {{ pressed: Promise<void>, stop: () => void }}
 */
function waitForKey() {
    const stdin = process.stdin;
    if (stdin.isTTY !== true) return { pressed: new Promise(() => { /* sin terminal no hay tecla que esperar */ }), stop() { /* nada que restaurar */ } };
    stdin.setRawMode(true);
    stdin.resume();
    /** @type {() => void} */
    let onData = () => { /* se reemplaza al crear la promesa */ };
    const pressed = new Promise((resolvePressed) => {
        onData = () => { resolvePressed(undefined); };
        stdin.once('data', onData);
    });
    function stop() {
        stdin.off('data', onData);
        stdin.setRawMode(false);
        stdin.pause();
    }
    return { pressed, stop };
}

/**
 * Muestra las cucardas del README. Si la salida es una terminal, las vuelve a pedir durante unos segundos
 * y muestra las que cambian, hasta que se aprieta una tecla o se cumple el tiempo.
 * @param {string} dir
 * @returns {Promise<void>}
 */
async function showBadges(dir) {
    /** @type {Badge[]} */
    let badges;
    try {
        badges = await readReadmeBadges(dir);
    } catch (err) {
        console.error(colored(`no se pudieron leer las cucardas del README: ${describeError(err)}`, 'warning'));
        return;
    }
    if (badges.length === 0) return;
    await sleep(BADGES_FIRST_WAIT_MS);
    let current = await Promise.all(badges.map(renderFetchedBadge));
    if (current.every((badge) => badge == null)) return;
    process.stdout.write(`cucardas: ${current.filter((badge) => badge != null).join(' ')}\n`);
    if (process.stdout.isTTY !== true) return;
    const hint = process.stdin.isTTY === true ? '(checking for changes, press any key to stop)' : '(checking for changes)';
    process.stdout.write(hint);
    const key = waitForKey();
    let pressed = false;
    key.pressed.then(() => { pressed = true; }, () => { /* la espera de la tecla no falla */ });
    const end = Date.now() + BADGES_CHECK_MS;
    try {
        while (!pressed && Date.now() < end) {
            await Promise.race([sleep(Math.min(BADGES_INTERVAL_MS, end - Date.now())), key.pressed]);
            if (pressed || Date.now() >= end) break;
            const previous = current;
            const updated = await Promise.all(badges.map(renderFetchedBadge));
            const changed = updated.filter((badge, index) => badge != null && badge !== previous[index]);
            if (changed.length > 0) process.stdout.write(`${ANSI_CLEAR_LINE}cambió: ${changed.join(' ')}\n${hint}`);
            current = updated;
        }
    } finally {
        key.stop();
        process.stdout.write(ANSI_CLEAR_LINE);
    }
}

if (import.meta.main) {
    runMain(() => main(process.argv.slice(2)), EXIT_CODE.configError);
}
