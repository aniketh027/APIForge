/**
 * ============================================================
 * APIForge Frontend - Client-Side Application
 * ============================================================
 *
 * Vanilla JavaScript — no frameworks.
 * Communicates with POST /api/compile to run the compiler
 * pipeline and display results from every phase.
 *
 * Features:
 * - Line-accurate error highlighting (gutter & editor)
 * - Enhanced error cards with code excerpts and pointer arrows
 * - Dynamic compilation summary metrics
 * - Interactive clickable status bar phases
 * - Clean state management
 *
 * ============================================================
 */

// ── Constants ───────────────────────────────────────────────

const PHASE_ORDER = ['lexer', 'parser', 'semantic', 'ir', 'optimizer', 'codegen'];

const TAB_IDS = [
    'tokens', 'ast', 'diagram', 'symboltable', 'ir',
    'optimized-ir', 'sql', 'endpoints', 'live-api', 'api', 'swagger'
];

const PHASE_TAB_MAP = {
    lexer: 'tokens',
    parser: 'ast',
    semantic: 'symboltable',
    ir: 'ir',
    optimizer: 'optimized-ir',
    codegen: 'sql'
};

// ── DOM References ──────────────────────────────────────────

const editor           = document.getElementById('dsl-editor');
const lineNumbers      = document.getElementById('line-numbers');
const editorBackdrop   = document.getElementById('editor-backdrop');
const editorHighlights = document.getElementById('editor-highlights');
const compileBtn       = document.getElementById('compile-btn');
const clearBtn         = document.getElementById('clear-btn');
const downloadBtn      = document.getElementById('download-btn');
const downloadSection  = document.getElementById('download-section');
const outputContent    = document.getElementById('compiler-output-content');
const errorPanel       = document.getElementById('error-panel');
const summaryPanel     = document.getElementById('compilation-summary');
const summaryContent   = document.getElementById('compilation-summary-content');
const workspaceName    = document.getElementById('source-name');
const pipelineState    = document.getElementById('pipeline-state');
const headerStatus     = document.getElementById('header-status');
const headerStatusText = document.getElementById('header-status-text');
const targetButtons    = document.querySelectorAll('.target-option');
const TARGET_LABELS    = { mysql: 'MySQL', postgres: 'PostgreSQL' };

// Set of line numbers with compiler errors (1-indexed)
const errorLines = new Set();

// Store last successful compilation for download
let lastCompileResult = null;
let isCompiling = false;
let selectedTarget = 'mysql';
let projectWorkspace = null;
// Every source edit/reset or target change invalidates pending compilation output.
let targetRevision = 0;

// Live actions have their own revision; compiler response ordering remains independent.
let lastCompiledSource = null;
let lastCompiledTarget = null;
let liveOperations = [];
let liveSessionId = null;
let liveRevision = 0;
let liveState = 'Not running';
let liveMessage = '';
let liveExpiryTimer = null;
let liveStartPending = false;
let liveStopPending = null;
let liveSelectedEndpoint = 0;

function liveCurrent() {
    return lastCompiledSource !== null && editor.value === lastCompiledSource && selectedTarget === lastCompiledTarget;
}

async function liveCall(action, body, keepalive = false) {
    const response = await fetch('/api/live/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), keepalive
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || data?.success !== true) {
        const error = new Error(typeof data?.error === 'string' && data.error.trim() ? data.error : 'Live API request failed.');
        error.code = data?.code;
        throw error;
    }
    return data;
}

function invalidateLive(message = '', keepalive = false) {
    liveRevision++;
    clearTimeout(liveExpiryTimer);
    const sessionId = liveSessionId;
    liveSessionId = null;
    liveState = sessionId || liveStopPending ? 'Stopping…' : liveStartPending ? 'Starting…' : 'Not running';
    liveMessage = message;
    if (sessionId) {
        const stop = liveCall('stop', { sessionId }, keepalive);
        liveStopPending = stop;
        const settle = confirmed => {
            if (liveStopPending !== stop) return;
            liveStopPending = null;
            liveState = confirmed ? 'Stopped / expired' : 'Stop unconfirmed';
            if (!confirmed && !liveMessage) liveMessage = 'The server did not confirm that the live API stopped.';
            renderLiveUI();
        };
        stop.then(() => settle(true), () => settle(false));
    }
    renderLiveUI();
}

function captureLiveCompilation(data, source, target) {
    lastCompiledSource = source; lastCompiledTarget = target;
    liveSelectedEndpoint = 0;
    const { status, endpoints } = getGeneratedEndpointInfo(data.generatedFiles);
    liveOperations = endpoints;
    liveMessage = status !== 'available' ? 'Generated OpenAPI is unavailable.'
        : endpoints.length ? '' : 'The generated OpenAPI contains no endpoints to run.';
    renderLiveUI();
}

function renderLiveUI() {
    const pane = document.getElementById('output-live-api');
    if (!pane) return;
    if (lastCompiledSource === null) {
        pane.innerHTML = emptyState('Live API', 'Compile successfully to start a live generated API.'); return;
    }
    const current = liveCurrent();
    const running = !!liveSessionId;
    const focused = document.activeElement;
    const restoreAction = pane.contains(focused) && ['live-start', 'live-stop', 'live-status', 'live-send'].includes(focused.id);
    pane.innerHTML = `<div class="live-card">
        <div class="live-card-heading"><strong>${escapeHtml(TARGET_LABELS[lastCompiledTarget])} · ${liveOperations.length} generated ${liveOperations.length === 1 ? 'endpoint' : 'endpoints'}</strong>
            <span id="live-status" role="status" aria-live="polite" tabindex="-1">${escapeHtml(liveState)}</span></div>
        <p>Local disposable runtime. One live API; automatically removed after 15 minutes.</p>
        <p id="live-message" role="status" aria-live="polite">${escapeHtml(current ? liveMessage : 'Source or target changed. Compile again before starting the live API.')}</p>
        <div class="live-actions"><button id="live-start" class="btn" type="button" ${!current || running || liveState === 'Starting…' || liveState === 'Stopping…' || !liveOperations.length ? 'disabled' : ''}>Start live API</button>
            ${running ? '<button id="live-stop" class="btn" type="button">Stop live API</button>' : ''}</div>
        ${running ? `<div class="live-builder">
            <label for="live-endpoint">Endpoint</label><select id="live-endpoint">${liveOperations.map((entry, index) => `<option value="${index}" ${index === liveSelectedEndpoint ? 'selected' : ''}>${escapeHtml(entry.method + ' ' + entry.path)}</option>`).join('')}</select>
            <div id="live-parameters"></div>
            <label for="live-query">Query string (optional)</label><input id="live-query" placeholder="limit=20&page=1">
            <div id="live-body-control"><label for="live-body">JSON request body</label><textarea id="live-body" rows="7" spellcheck="false">{}</textarea></div>
            <button id="live-send" class="btn" type="button">Send request</button>
            <div id="live-http-status" class="sr-only" role="status"></div>
            <div id="live-response" aria-label="Generated API response"></div>
        </div>` : ''}
    </div>`;
    pane.querySelector('#live-start').addEventListener('click', startLive);
    if (running) {
        pane.querySelector('#live-stop').addEventListener('click', () => invalidateLive());
        pane.querySelector('#live-endpoint').addEventListener('change', event => {
            const index = event.target.selectedIndex;
            if (!liveOperations[index]) {
                event.target.selectedIndex = liveSelectedEndpoint;
                return;
            }
            liveSelectedEndpoint = index;
            renderLiveParameters();
            document.getElementById('live-query').value = '';
            document.getElementById('live-body').value = '{}';
            document.getElementById('live-response').replaceChildren();
            document.getElementById('live-http-status').textContent = '';
            document.getElementById('live-message').textContent = '';
            document.getElementById('live-status').textContent = 'Running';
        });
        pane.querySelector('#live-send').addEventListener('click', sendLive);
        renderLiveParameters();
    }
    if (restoreAction) {
        const action = pane.querySelector(running ? '#live-stop' : '#live-start');
        (action.disabled ? pane.querySelector('#live-status') : action).focus({ preventScroll: true });
    }
}

function renderLiveParameters() {
    const entry = liveOperations[liveSelectedEndpoint];
    const parameters = [...new Set(Array.from(entry.path.matchAll(/\{([^}]+)\}/g), match => match[1]))];
    document.getElementById('live-parameters').innerHTML = parameters.map((name, index) =>
        `<label for="live-param-${index}">Path parameter: ${escapeHtml(name)}</label><input id="live-param-${index}" data-live-param="${escapeHtml(name)}" required>`).join('');
    document.getElementById('live-body-control').hidden = !entry.operation.requestBody;
    document.getElementById('live-body').disabled = !entry.operation.requestBody;
}

async function startLive() {
    if (!liveCurrent() || liveSessionId || liveStartPending || liveStopPending || !liveOperations.length) return;
    liveStartPending = true;
    const revision = ++liveRevision;
    const source = lastCompiledSource, target = lastCompiledTarget;
    liveState = 'Starting…'; liveMessage = ''; renderLiveUI();
    try {
        const data = await liveCall('start', { source, target });
        const sessionId = typeof data.sessionId === 'string' && data.sessionId.trim() ? data.sessionId : null;
        const expiresAt = typeof data.expiresAt === 'string' ? Date.parse(data.expiresAt) : NaN;
        if (revision !== liveRevision || !liveCurrent()) {
            if (sessionId) await liveCall('stop', { sessionId }).catch(() => {});
            return;
        }
        if (!sessionId || !Number.isFinite(expiresAt)) {
            if (sessionId) await liveCall('stop', { sessionId }).catch(() => {});
            throw new Error('The live API returned incomplete session details.');
        }
        const remaining = expiresAt - Date.now();
        if (remaining <= 0) {
            await liveCall('stop', { sessionId }).catch(() => {});
            if (revision !== liveRevision) return;
            liveState = 'Stopped / expired';
            liveMessage = 'The live API session expired before it became available. Start again.';
            return;
        }
        liveSessionId = sessionId; liveState = 'Running';
        liveExpiryTimer = setTimeout(() => invalidateLive('Live session stopped or expired. Start again.'), remaining);
    } catch (error) {
        if (revision !== liveRevision) return;
        liveState = 'Error'; liveMessage = error.message;
    } finally {
        liveStartPending = false;
        if (liveState === 'Starting…') liveState = 'Not running';
        renderLiveUI();
    }
}

async function sendLive() {
    const send = document.getElementById('live-send');
    if (!liveSessionId || !liveCurrent() || !send || send.getAttribute('aria-disabled') === 'true') return;
    const entry = liveOperations[liveSelectedEndpoint];
    const revision = liveRevision, sessionId = liveSessionId;
    const message = document.getElementById('live-message');
    let path = entry.path, body;
    for (const input of document.querySelectorAll('[data-live-param]')) {
        if (!input.value.trim()) { message.textContent = 'Enter path parameter: ' + input.dataset.liveParam; input.focus(); return; }
        if (!input.value.isWellFormed()) {
            message.textContent = 'Enter valid Unicode for path parameter: ' + input.dataset.liveParam;
            input.focus();
            return;
        }
        path = path.replaceAll('{' + input.dataset.liveParam + '}', encodeURIComponent(input.value));
    }
    const queryInput = document.getElementById('live-query');
    const query = queryInput.value.trimStart().replace(/^\?/, '');
    if (/^[a-z][a-z0-9+.-]*:\/\/|^\/\/|[#\r\n]/i.test(query)) {
        message.textContent = 'Enter a query component, such as limit=20&page=1.';
        queryInput.focus();
        return;
    }
    if (query) path += '?' + query;
    if (entry.operation.requestBody) {
        const bodyInput = document.getElementById('live-body');
        try { body = JSON.parse(bodyInput.value); }
        catch {
            message.textContent = 'Enter valid JSON before sending.';
            bodyInput.focus();
            return;
        }
    }
    const endpoint = document.getElementById('live-endpoint');
    send.setAttribute('aria-disabled', 'true');
    endpoint.disabled = true;
    document.getElementById('live-status').textContent = 'Sending…'; message.textContent = '';
    const response = document.getElementById('live-response');
    const responseStatus = document.getElementById('live-http-status');
    response.replaceChildren();
    responseStatus.textContent = '';
    try {
        const data = await liveCall('request', { sessionId, method: entry.method, path, ...(body !== undefined ? { body } : {}) });
        if (revision !== liveRevision || sessionId !== liveSessionId) return;
        if (!Number.isInteger(data.status) || data.status < 100 || data.status > 599) {
            throw new Error('The live API returned an invalid HTTP status.');
        }
        const status = document.createElement('strong');
        const phrases = { 200: 'OK', 201: 'Created', 204: 'No Content', 400: 'Bad Request', 404: 'Not Found', 409: 'Conflict', 500: 'Internal Server Error', 503: 'Service Unavailable' };
        const duration = Number.isFinite(data.durationMs) && data.durationMs >= 0 ? ` · ${data.durationMs} ms` : '';
        status.textContent = 'HTTP ' + data.status + (phrases[data.status] ? ' ' + phrases[data.status] : '') + duration;
        response.append(status);
        responseStatus.textContent = status.textContent;
        const headersMap = data.headers;
        const headerLines = headersMap && typeof headersMap === 'object' && !Array.isArray(headersMap)
            ? Object.entries(headersMap).map(([name, value]) => name + ': ' + value)
            : [];
        if (headerLines.length) {
            const headers = document.createElement('pre');
            headers.className = 'live-response-headers';
            headers.tabIndex = 0;
            headers.setAttribute('role', 'region');
            headers.setAttribute('aria-label', 'Response headers');
            headers.textContent = headerLines.join('\n');
            response.append(headers);
        }
        if (entry.method !== 'HEAD' && data.status >= 200 && ![204, 205, 304].includes(data.status) && data.body !== undefined) {
            const content = document.createElement('pre');
            content.className = 'live-response-body';
            content.tabIndex = 0;
            content.setAttribute('role', 'region');
            content.setAttribute('aria-label', 'Response body');
            content.textContent = typeof data.body === 'string' ? data.body : JSON.stringify(data.body, null, 2);
            response.append(content);
        }
    } catch (error) {
        if (revision !== liveRevision) return;
        if (error.code === 'LIVE_SESSION_INVALID') {
            clearTimeout(liveExpiryTimer); liveSessionId = null; liveState = 'Stopped / expired'; liveMessage = error.message; renderLiveUI();
        } else { message.textContent = error.message; document.getElementById('live-status').textContent = 'Error'; }
    } finally {
        if (revision === liveRevision && liveSessionId === sessionId) {
            send.removeAttribute('aria-disabled');
            endpoint.disabled = false;
            if (!message.textContent) document.getElementById('live-status').textContent = 'Running';
        }
    }
}

function selectTarget(target) {
    if (!Object.hasOwn(TARGET_LABELS, target) || target === selectedTarget) return;
    selectedTarget = target;
    targetButtons.forEach(button => {
        button.setAttribute('aria-pressed', String(button.dataset.target === target));
    });
    invalidateCompilation('Target changed', `Compile again to generate ${TARGET_LABELS[target]} output.`);
    projectWorkspace?.changed();
}

function emptyState(title = 'No compilation yet', message = 'Write APIForge DSL and press Compile.') {
    return `<div class="output-placeholder">
        <div class="empty-state">
            <strong>${escapeHtml(title)}</strong>
            <span>${escapeHtml(message)}</span>
        </div>
    </div>`;
}

function resetOutputPanes(title, message) {
    TAB_IDS.forEach(id => {
        const pane = document.getElementById('output-' + id);
        if (id === 'live-api') renderLiveUI();
        else if (pane) pane.innerHTML = emptyState(title, message);
    });
}

function setCompilerAvailability(isAvailable) {
    if (!headerStatus || !headerStatusText) return;
    headerStatus.classList.toggle('unavailable', !isAvailable);
    headerStatusText.textContent = isAvailable ? 'Compiler ready' : 'Compiler unavailable';
}

// ═════════════════════════════════════════════════════════════
// LINE NUMBERS & EDITOR HIGHLIGHTS (TASK 1 & TASK 6)
// ═════════════════════════════════════════════════════════════

function updateEditorDecorations() {
    const lines = editor.value.split('\n');
    lineNumbers.innerHTML = lines.map((_, i) => {
        const lineNum = i + 1;
        const isError = errorLines.has(lineNum);
        const cls = isError ? 'line-error' : '';
        return `<div class="${cls}" data-line="${lineNum}">${lineNum}</div>`;
    }).join('');
    if (editorHighlights) {
        editorHighlights.innerHTML = lines.map((_, i) => {
            const isError = errorLines.has(i + 1);
            return `<div class="${isError ? 'highlight-error' : ''}"></div>`;
        }).join('');
    }
    syncScroll();
}

function syncScroll() {
    lineNumbers.scrollTop = editor.scrollTop;
    if (editorBackdrop) {
        editorBackdrop.scrollTop = editor.scrollTop;
        editorBackdrop.scrollLeft = editor.scrollLeft;
    }
}

function clearErrorHighlights() {
    errorLines.clear();
    updateEditorDecorations();
}

// ═════════════════════════════════════════════════════════════
// TAB SWITCHING
// ═════════════════════════════════════════════════════════════

function switchTab(tabId) {
    const tabBtn = document.getElementById('tab-' + tabId);
    const pane = document.getElementById('output-' + tabId);
    if (!tabBtn || !pane) return;

    // Deactivate all tabs and panes
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.remove('active');
        btn.setAttribute('aria-selected', 'false');
        btn.setAttribute('tabindex', '-1');
    });
    document.querySelectorAll('.output-pane').forEach(pane => {
        pane.classList.remove('active');
        pane.hidden = true;
    });

    tabBtn.classList.add('active');
    tabBtn.setAttribute('aria-selected', 'true');
    tabBtn.setAttribute('tabindex', '0');
    pane.classList.add('active');
    pane.hidden = false;
}

// ═════════════════════════════════════════════════════════════
// STATUS BAR & CLICKABLE PHASES (TASK 4 & TASK 5)
// ═════════════════════════════════════════════════════════════

function setPhaseStatus(phase, status) {
    const el = document.getElementById('status-' + phase);
    if (!el) return;
    const icon = el.querySelector('.status-icon');
    icon.className = 'status-icon ' + status;
    if (status === 'success') icon.textContent = '✓';
    else if (status === 'error') icon.textContent = '✗';
    else if (status === 'skipped') icon.textContent = '–';
    else if (status === 'active') icon.textContent = '•';
    else icon.textContent = '○';
    const readableStatus = status === 'error' ? 'failed' : status;
    el.setAttribute('aria-label', `${el.querySelector('.status-label').textContent} phase: ${readableStatus}`);
}

function resetAllStatus() {
    PHASE_ORDER.forEach(phase => setPhaseStatus(phase, 'pending'));
    if (pipelineState) pipelineState.textContent = 'Waiting for compilation';
}

function applyPhaseStatuses(phases, isSuccess, failingPhase, phaseStates) {
    if (phaseStates && PHASE_ORDER.some(phase => Object.hasOwn(phaseStates, phase))) {
        PHASE_ORDER.forEach(phase => setPhaseStatus(phase,
            phaseStates[phase] === 'succeeded' ? 'success' : phaseStates[phase] === 'failed' ? 'error' : 'skipped'));
        if (pipelineState) pipelineState.textContent = isSuccess ? 'All phases completed' : `${formatPhaseName(failingPhase || 'compiler')} failed`;
        return;
    }
    if (!phases && !isSuccess) {
        PHASE_ORDER.forEach(phase => setPhaseStatus(phase, 'skipped'));
        if (pipelineState) pipelineState.textContent = `${formatPhaseName(failingPhase || 'compiler')} failed`;
        return;
    }

    if (isSuccess) {
        PHASE_ORDER.forEach(phase => setPhaseStatus(phase, 'success'));
        if (pipelineState) pipelineState.textContent = 'All phases completed';
        return;
    }

    // Determine the failing phase index
    const phaseName = typeof failingPhase === 'string' ? failingPhase.trim() : '';
    let failedIndex = PHASE_ORDER.indexOf(phaseName);
    if (failedIndex === -1) {
        failedIndex = PHASE_ORDER.findIndex(p => phases[p] === false);
    }

    PHASE_ORDER.forEach((phase, idx) => {
        if (failedIndex === -1) {
            setPhaseStatus(phase, phases[phase] ? 'success' : 'error');
        } else if (idx < failedIndex) {
            setPhaseStatus(phase, 'success');
        } else if (idx === failedIndex) {
            setPhaseStatus(phase, 'error');
        } else {
            setPhaseStatus(phase, 'skipped');
        }
    });

    if (pipelineState) pipelineState.textContent = `${formatPhaseName(phaseName || PHASE_ORDER[failedIndex] || 'compiler')} failed`;
}

function formatPhaseName(phase) {
    phase = typeof phase === 'string' ? phase.trim() : '';
    if (phase === 'codegen') return 'CodeGen';
    if (phase === 'ir') return 'IR';
    return phase ? phase.charAt(0).toUpperCase() + phase.slice(1) : 'Compiler';
}

function setupPhaseClickHandlers() {
    document.querySelectorAll('.status-item').forEach(item => {
        item.addEventListener('click', event => {
            const phase = item.getAttribute('data-phase');
            const tabId = Object.hasOwn(PHASE_TAB_MAP, phase) ? PHASE_TAB_MAP[phase] : null;
            if (tabId) switchTab(tabId);
            if (errorPanel.classList.contains('visible')) {
                const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                errorPanel.scrollIntoView({ behavior: reducedMotion ? 'instant' : 'smooth', block: 'nearest' });
            } else if (event.detail === 0 && tabId) {
                document.getElementById('tab-' + tabId)?.focus();
            }
        });
    });
}

// ═════════════════════════════════════════════════════════════
// COMPILATION SUMMARY (TASK 3)
// ═════════════════════════════════════════════════════════════

function renderSummary(data = {}, target = 'mysql') {
    data = data || {};
    if (!summaryPanel || !summaryContent) return;
    const targetLabel = target === 'postgres' ? 'PostgreSQL' : 'MySQL';

    const entities = Array.isArray(data.ast?.entities) ? namedAstNodes(data.ast.entities) : null;
    const entitiesCount = entities ? entities.length : Object.keys(data.symbolTable || {}).length;

    let fieldsCount = 0;
    if (entities) {
        fieldsCount = entities.reduce((sum, entity) => sum + namedAstNodes(entity.fields).length, 0);
    } else if (data.symbolTable) {
        Object.keys(data.symbolTable).forEach(eName => {
            if (data.symbolTable[eName] && data.symbolTable[eName].fields) {
                fieldsCount += Object.keys(data.symbolTable[eName].fields).length;
            }
        });
    }

    const optimizationsCount = optimizationEntries(data.optimizations).length;

    const filesCount = (data.generatedFiles && Array.isArray(data.generatedFiles))
        ? data.generatedFiles.length
        : 0;
    const warnings = Array.isArray(data.warnings)
        ? data.warnings.filter(warning => typeof warning?.message === 'string' && warning.message.trim()) : [];
    const warningsCount = warnings.length;
    const relationshipsCount = namedAstNodes(data.ast?.relations).length;
    const endpointInfo = getGeneratedEndpointInfo(data.generatedFiles);
    const endpointsValue = endpointInfo.status === 'available' ? endpointInfo.endpoints.length : 'Unavailable';
    const endpointLabel = endpointInfo.status === 'available' && endpointsValue === 1 ? 'endpoint' : 'endpoints';

    summaryPanel.classList.add('visible');
    summaryContent.innerHTML = `
        <span class="summary-icon" aria-hidden="true">✓</span>
        <div class="summary-body">
            <div class="summary-title">Compiled successfully</div>
            <div class="summary-grid">
                <span class="summary-item" data-summary-metric="entities"><span class="summary-value">${entitiesCount}</span> <span class="summary-label">${entitiesCount === 1 ? 'entity' : 'entities'}</span></span>
                <span class="summary-item" data-summary-metric="fields"><span class="summary-value">${fieldsCount}</span> <span class="summary-label">${fieldsCount === 1 ? 'field' : 'fields'}</span></span>
                <span class="summary-item" data-summary-metric="relationships"><span class="summary-value">${relationshipsCount}</span> <span class="summary-label">${relationshipsCount === 1 ? 'relationship' : 'relationships'}</span></span>
                <span class="summary-item" data-summary-metric="endpoints"><span class="summary-value">${endpointsValue}</span> <span class="summary-label">${endpointLabel}</span></span>
                <span class="summary-item" data-summary-metric="files"><span class="summary-value">${filesCount}</span> <span class="summary-label">${filesCount === 1 ? 'generated file' : 'generated files'}</span></span>
                <span class="summary-item summary-target" data-summary-metric="target"><span class="summary-value">${targetLabel}</span> <span class="summary-label">target</span></span>
            </div>
            <div class="summary-details">
                <span data-summary-metric="optimizations"><span class="summary-detail-value">${optimizationsCount}</span> ${optimizationsCount === 1 ? 'optimization' : 'optimizations'}</span>
                ${warningsCount ? `<span class="summary-warning" data-summary-metric="warnings"><span class="summary-detail-value">${warningsCount}</span> ${warningsCount === 1 ? 'warning' : 'warnings'}</span>` : ''}
            </div>
            ${renderWarnings(warnings)}
        </div>
    `;
}

function namedAstNodes(nodes) {
    return Array.isArray(nodes) ? nodes.filter(node => typeof node?.name === 'string') : [];
}

// Shared pure OpenAPI extraction; no source parsing or route-generation assumptions.
function findGeneratedFile(files, path) {
    return Array.isArray(files) ? files.find(file => file?.path === path) : undefined;
}

function getGeneratedEndpointInfo(files) {
    const swaggerFile = findGeneratedFile(files, 'swagger.json');
    if (!swaggerFile) return { status: 'missing', endpoints: [] };

    const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    let spec;
    try {
        spec = JSON.parse(swaggerFile.content);
        if (!isObject(spec) || (spec.paths !== undefined && !isObject(spec.paths))) {
            return { status: 'unreadable', endpoints: [] };
        }
    } catch (error) {
        return { status: 'unreadable', endpoints: [] };
    }

    const methods = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace'];
    const endpoints = [];
    Object.entries(spec.paths || {}).forEach(([path, item]) => {
        if (!path.startsWith('/') || !isObject(item)) return;
        methods.forEach(method => {
            if (Object.prototype.hasOwnProperty.call(item, method) && isObject(item[method])) {
                endpoints.push({ method: method.toUpperCase(), path, operation: item[method] });
            }
        });
    });
    return { status: 'available', endpoints };
}

function renderWarnings(warnings) {
    if (!warnings.length) return '';
    return `<div class="warning-list" role="region" aria-label="Compiler warnings">${warnings.map(warning => {
        const frames = APIForgeSourceFrame.sourceFrame(editor.value, warning);
        const excerpt = frames.length ? `<pre class="warning-excerpt">${frames.map(frame =>
            `${frame.line} | ${escapeHtml(frame.text)}${frame.pointer ? `\n${' '.repeat(String(frame.line).length)} | ${escapeHtml(frame.pointer)}` : ''}`
        ).join('\n')}</pre>` : '';
        return `<div class="warning-item">
            <div class="warning-heading">${escapeHtml(formatPhaseName(typeof warning.phase === 'string' ? warning.phase : 'compiler'))} warning
                <span class="warning-code" title="${escapeHtml(warning.symbol)}">${escapeHtml(warning.code)}</span>
            </div>
            <div class="warning-message">${escapeHtml(warning.message)}</div>
            ${excerpt}
            ${warning.hint ? `<div class="warning-hint">Hint: ${escapeHtml(warning.hint)}</div>` : ''}
        </div>`;
    }).join('')}</div>`;
}

function optimizationEntries(entries) {
    return Array.isArray(entries)
        ? entries.filter(entry => typeof entry?.pass === 'string' && entry.pass.trim()
            && typeof entry.description === 'string' && entry.description.trim())
        : [];
}

function hideSummary() {
    if (!summaryPanel || !summaryContent) return;
    summaryPanel.classList.remove('visible');
    summaryContent.innerHTML = '';
}

// ═════════════════════════════════════════════════════════════
// ENHANCED ERROR DISPLAY & HIGHLIGHTING (TASK 1 & TASK 2)
// ═════════════════════════════════════════════════════════════

function compilerErrorMessage(error) {
    const message = [error?.diagnostic?.message, error?.userMessage, error?.message, error]
        .find(value => typeof value === 'string' ? value.trim() : Number.isFinite(value));
    return message === undefined ? '' : String(message);
}

function compilerErrors(data) {
    if (Array.isArray(data.diagnostics)) {
        const diagnostics = data.diagnostics.filter(diagnostic => typeof diagnostic?.message === 'string' && diagnostic.message.trim());
        if (diagnostics.length) return diagnostics.map(diagnostic => ({ diagnostic }));
    }
    if (Array.isArray(data.errors)) {
        const errors = data.errors.filter(error => compilerErrorMessage(error));
        if (errors.length) return errors;
    }
    const message = typeof data.error === 'string' && data.error.trim() ? data.error : 'Unknown compilation error.';
    return [{ message }];
}

function showError(phase, errors) {
    errorPanel.classList.add('visible');
    const phaseHeader = `${formatPhaseName(phase || 'compiler')} error`;

    // Register all error lines for highlighting
    errorLines.clear();

    const formattedErrors = (errors || []).map(err => {
        const diagnostic = err.diagnostic || err;
        let line = Number.isSafeInteger(diagnostic.line) && diagnostic.line > 0 ? diagnostic.line : null;
        let column = Number.isSafeInteger(diagnostic.column) && diagnostic.column > 0 ? diagnostic.column : null;
        const message = compilerErrorMessage(err) || 'Unknown compilation error.';

        // Extract line/column from message if not directly set
        if (!err.diagnostic && !line) {
            const m = message.match(/\bline\s+(\d+)\b/i);
            const parsed = Number(m?.[1]);
            if (Number.isSafeInteger(parsed) && parsed > 0) line = parsed;
        }
        if (!err.diagnostic && !column) {
            const m = message.match(/\bcolumn\s+(\d+)\b/i);
            const parsed = Number(m?.[1]);
            if (Number.isSafeInteger(parsed) && parsed > 0) column = parsed;
        }

        if (line) {
            errorLines.add(line);
        }

        // Clean up message prefix if redundant
        let displayMessage = message;
        displayMessage = displayMessage.replace(/^Syntax Error at line \d+, column \d+:\s*/i, '');
        displayMessage = displayMessage.replace(/^Semantic Error:\s*/i, '');

        // Location text
        let locationText = '';
        if (line && column) {
            locationText = `Line ${line}, Column ${column}`;
        } else if (line) {
            locationText = `Line ${line}`;
        }

        const frames = APIForgeSourceFrame.sourceFrame(editor.value, { ...diagnostic, line, column });
        frames.forEach(frame => errorLines.add(frame.line));
        const excerptHtml = frames.length ? `<div class="error-excerpt">${frames.map(frame => `
            <div class="error-source-line"><span class="error-line-number">${frame.line} │</span>${escapeHtml(frame.text)}</div>
            ${frame.pointer ? `<div class="error-pointer-line">${escapeHtml(frame.pointer)}</div>` : ''}
        `).join('')}</div>` : '';

        return `
            <div class="error-card">
                <div class="error-heading">
                    <div class="error-phase-title">${escapeHtml(err.diagnostic && typeof diagnostic.phase === 'string' && diagnostic.phase.trim()
                        ? `${formatPhaseName(diagnostic.phase)} error` : phaseHeader)}</div>
                    ${diagnostic.code ? `<span class="error-code" title="${escapeHtml(diagnostic.symbol || diagnostic.code)}">${escapeHtml(diagnostic.code)}</span>` : ''}
                </div>
                <div class="error-message-text">${escapeHtml(displayMessage)}</div>
                ${excerptHtml}
                ${diagnostic.hint ? `<div class="error-location">Hint: ${escapeHtml(diagnostic.hint)}</div>` : ''}
                ${locationText ? `<div class="error-location">${escapeHtml(locationText)}</div>` : ''}
            </div>
        `;
    }).join('');

    errorPanel.innerHTML = formattedErrors;

    // Apply visual highlights to editor and line numbers
    updateEditorDecorations();
}

function hideError() {
    errorPanel.classList.remove('visible');
    errorPanel.innerHTML = '';
    clearErrorHighlights();
}

// ═════════════════════════════════════════════════════════════
// RENDER: TOKENS
// ═════════════════════════════════════════════════════════════

function renderTokens(tokens) {
    const readable = Array.isArray(tokens) ? tokens.filter(token => typeof token?.type === 'string' && token.type.trim()) : [];
    if (readable.length === 0) {
        return '<p class="output-placeholder">No tokens to display.</p>';
    }

    const typeClass = {
        KEYWORD: 'token-keyword',
        DATATYPE: 'token-datatype',
        MODIFIER: 'token-modifier',
        IDENTIFIER: 'token-identifier',
        RELATION_TYPE: 'token-relation-type',
        EOF: 'token-eof'
    };

    const rows = readable.map((t, i) => {
        const cls = Object.hasOwn(typeClass, t.type) ? typeClass[t.type] : '';
        const hasLocation = Number.isInteger(t.line) && t.line > 0 && Number.isInteger(t.column) && t.column > 0;
        return `<tr>
            <td class="table-index">${String(i + 1).padStart(2, '0')}</td>
            <td class="${cls}">${escapeHtml(t.type)}</td>
            <td>${escapeHtml(t.value)}</td>
            <td class="table-location">${hasLocation ? `${t.line}:${t.column}` : '—'}</td>
        </tr>`;
    }).join('');

    return `<div class="table-shell" tabindex="0" role="region" aria-label="Compiler token table"><table class="token-table" aria-label="Compiler tokens">
        <thead><tr><th scope="col" aria-label="Token number">#</th><th scope="col">Type</th><th scope="col">Value</th><th scope="col">Location</th></tr></thead>
        <tbody>${rows}</tbody>
    </table></div>`;
}

// ═════════════════════════════════════════════════════════════
// RENDER: AST
// ═════════════════════════════════════════════════════════════

function renderAST(ast) {
    const entities = namedAstNodes(ast?.entities);
    if (!entities.length) {
        return '<p class="output-placeholder">No AST to display.</p>';
    }

    let html = '<div class="ast-tree">';
    html += '<div class="ast-node ast-root">Program</div>';

    const relations = namedAstNodes(ast.relations);
    const hasRelations = relations.length > 0;
    const lineLabel = line => Number.isInteger(line) && line > 0
        ? ` <span class="ast-line">(line ${line})</span>` : '';

    entities.forEach((entity, eIdx) => {
        const isLast = !hasRelations && (eIdx === entities.length - 1);
        const prefix = isLast ? '└── ' : '├── ';
        const childPrefix = isLast ? '    ' : '│   ';

        html += `<div class="ast-node">${prefix}Entity: <span class="ast-entity">"${escapeHtml(entity.name)}"</span>${lineLabel(entity.line)}</div>`;

        const fields = namedAstNodes(entity.fields);
        fields.forEach((field, fIdx) => {
            const isLastField = fIdx === fields.length - 1;
            const fPrefix = isLastField ? '└── ' : '├── ';
            const constraints = Array.isArray(field.constraints) && field.constraints.length > 0
                ? ` <span class="ast-constraint">[${escapeHtml(field.constraints.join(', '))}]</span>`
                : '';
            const validations = formatPreviewValidations(field.validations);
            const valStr = validations ? ` <span class="symbol-validation">[${escapeHtml(validations)}]</span>` : '';
            let defStr = '';
            if (field.defaultValue?.value !== undefined) {
                const defVal = typeof field.defaultValue.value === 'string' ? `"${field.defaultValue.value}"` : field.defaultValue.value;
                defStr = ` <span class="symbol-default">[DEFAULT ${escapeHtml(String(defVal))}]</span>`;
            }
            html += `<div class="ast-node">${childPrefix}${fPrefix}Field: <span class="ast-field">${escapeHtml(field.name)}</span> (<span class="ast-type">${escapeHtml(displayDataType(field))}</span>)${constraints}${valStr}${defStr}</div>`;
        });
    });

    if (hasRelations) {
        relations.forEach((rel, rIdx) => {
            const isLast = rIdx === relations.length - 1;
            const prefix = isLast ? '└── ' : '├── ';
            html += `<div class="ast-node">${prefix}Relation: <span class="ast-entity">${escapeHtml(rel.sourceEntity)}</span> --<span class="ast-field">${escapeHtml(rel.name)}</span>--> <span class="ast-entity">${escapeHtml(rel.targetEntity)}</span> <span class="ast-constraint">[${escapeHtml(rel.relationType)}]</span>${lineLabel(rel.line)}</div>`;
        });
    }

    html += '</div>';
    return html;
}

// ═════════════════════════════════════════════════════════════
// RENDER: SYMBOL TABLE
// ═════════════════════════════════════════════════════════════

function displayDataType(field) {
    if (typeof field.dataType !== 'string') return 'Unknown type';
    if (field.dataType !== 'ENUM') return field.dataType;

    const members = Array.isArray(field.enumValues)
        ? field.enumValues.filter(value => typeof value === 'string') : [];
    return members.length ? `ENUM(${members.map(value => JSON.stringify(value)).join(', ')})` : 'ENUM';
}

function formatPreviewValidations(validations) {
    if (!Array.isArray(validations)) return '';
    return validations.filter(validation => typeof validation?.type === 'string' && validation.type.trim()
        && (validation.value === null || ['string', 'number', 'boolean'].includes(typeof validation.value)))
        .map(({ type, value }) => `${type} ${value}`).join(', ');
}

// Logical model only: declaration order and relationships come directly from AST.
// Geometry is local to this render; no separate compilation-result cache is used.
function renderSchemaDiagram(ast) {
    const entities = Array.isArray(ast?.entities)
        ? ast.entities.filter(entity => entity && typeof entity.name === 'string') : [];
    if (!entities.length) return emptyState('No schema diagram available.', 'Compile a program containing entities.');

    const relations = Array.isArray(ast?.relations)
        ? ast.relations.filter(relation => relation &&
            ['name', 'sourceEntity', 'targetEntity', 'relationType'].every(key => typeof relation[key] === 'string')) : [];
    const entityIndex = new Map();
    entities.forEach(({ name }, index) => {
        if (!entityIndex.has(name)) entityIndex.set(name, index);
    });
    const cardWidth = 220, gap = 32;
    const width = entities.length * (cardWidth + gap) - gap;
    const markers = { PRIMARY_KEY: 'PRIMARY KEY', REQUIRED: 'REQUIRED', UNIQUE: 'UNIQUE' };
    let laneTop = 0;
    const lanes = relations.map(relation => {
        // Allow long legal identifiers to wrap without colliding with another lane.
        const height = 12 + 18 * (Math.ceil(relation.name.length / 18) + Math.ceil(relation.relationType.length / 18));
        const lane = { relation, labelTop: laneTop, y: laneTop + height };
        laneTop += height + 16;
        return lane;
    });
    const cardTop = relations.length ? laneTop + 12 : 0;
    const cards = entities.map((entity, index) => {
        const fields = Array.isArray(entity.fields) ? entity.fields.filter(field => field && typeof field.name === 'string') : [];
        return `<article class="schema-entity" aria-labelledby="schema-entity-${index}">
            <h3 id="schema-entity-${index}" class="schema-entity-name">${escapeHtml(entity.name)}</h3>
            <ul class="schema-fields" aria-label="Declared fields of ${escapeHtml(entity.name)}">${fields.map(field => {
                const type = displayDataType(field);
                const constraints = Array.isArray(field.constraints) ? field.constraints : [];
                return `<li class="schema-field"><span class="schema-field-name">${escapeHtml(field.name)}</span>
                    <span class="schema-field-type">${escapeHtml(type)}</span>
                    <span class="schema-constraints">${Object.entries(markers).filter(([key]) => constraints.includes(key))
                        .map(([, label]) => `<span class="schema-constraint">${label}</span>`).join('')}</span></li>`;
            }).join('')}</ul></article>`;
    }).join('');
    let paths = '';
    const labels = lanes.map(({ relation, labelTop, y }, index) => {
        const source = entityIndex.get(relation.sourceEntity) ?? -1;
        const target = entityIndex.get(relation.targetEntity) ?? -1;
        // Separate attachment points also make self and reciprocal relations visible.
        const sourceX = source * (cardWidth + gap) + cardWidth * (2 * index + 1) / (2 * relations.length + 1);
        const targetX = target * (cardWidth + gap) + cardWidth * (2 * index + 2) / (2 * relations.length + 1);
        if (source >= 0 && target >= 0) {
            paths += `<path class="schema-connector" data-relation-index="${index}" d="M ${sourceX} ${cardTop} V ${y} H ${targetX} V ${cardTop}" marker-end="url(#schema-arrow)"/>`;
        }
        // Unknown endpoints in incomplete input stay textual; never fabricate a card.
        const center = source >= 0 && target >= 0 ? (sourceX + targetX) / 2 : width / 2;
        return `<li class="schema-relation" style="left:${Math.max(0, Math.min(width - 200, center - 100))}px;top:${labelTop}px"
            data-source="${escapeHtml(relation.sourceEntity)}" data-target="${escapeHtml(relation.targetEntity)}">
            <span class="sr-only">From ${escapeHtml(relation.sourceEntity)} to ${escapeHtml(relation.targetEntity)}: </span>
            <span class="schema-relation-name">${escapeHtml(relation.name)}</span>
            <span class="schema-cardinality">${escapeHtml(relation.relationType)}</span>
            ${source < 0 || target < 0 ? '<span class="schema-cardinality">Endpoint unavailable</span>' : ''}</li>`;
    }).join('');
    return `<p class="schema-caption">Logical DSL model · declared fields${relations.length ? ' · arrows point to the target entity' : ' · no declared relationships'}</p>
        <div class="schema-scroll" role="region" aria-label="Entity relationship diagram" tabindex="0">
            <div class="schema-board" style="width:${width}px">
                <svg class="schema-connectors" width="${width}" height="${cardTop + 2}" aria-hidden="true" focusable="false">
                    <defs><marker id="schema-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor"/></marker></defs>${paths}</svg>
                <ul class="schema-relations" aria-label="Declared relationships">${labels}</ul>
                <div class="schema-entities" style="grid-template-columns:repeat(${entities.length},${cardWidth}px);padding-top:${cardTop}px">${cards}</div>
            </div>
        </div>`;
}

function renderSymbolTable(symbolTable) {
    if (!symbolTable || Object.keys(symbolTable).length === 0) {
        return '<p class="output-placeholder">No symbol table to display.</p>';
    }

    let rows = '';
    Object.keys(symbolTable).forEach(entityName => {
        const entity = symbolTable[entityName];
        if (!entity || !entity.fields) return;
        const fields = Object.entries(entity.fields).filter(([, field]) => field && typeof field === 'object' && !Array.isArray(field));
        fields.forEach(([fieldName, field], fIdx) => {
            const constraints = Array.isArray(field.constraints) && field.constraints.length > 0
                ? field.constraints.map(c => `<span class="symbol-constraint">${escapeHtml(c)}</span>`).join(', ')
                : '—';
            const validations = formatPreviewValidations(field.validations) || '—';
            const defaultVal = field.defaultValue?.value !== undefined
                ? (typeof field.defaultValue.value === 'string' ? `"${field.defaultValue.value}"` : String(field.defaultValue.value))
                : '—';

            rows += `<tr>
                <td class="symbol-entity">${fIdx === 0 ? escapeHtml(entityName) : ''}</td>
                <td class="symbol-field">${escapeHtml(fieldName)}</td>
                <td class="symbol-type">${escapeHtml(displayDataType(field))}</td>
                <td>${constraints}</td>
                <td class="symbol-validation">${escapeHtml(validations)}</td>
                <td class="symbol-default">${escapeHtml(defaultVal)}</td>
                <td class="symbol-line">${Number.isInteger(field.line) && field.line > 0 ? field.line : '—'}</td>
            </tr>`;
        });
    });

    if (!rows) return '<p class="output-placeholder">No symbols to display.</p>';
    return `<div class="table-shell" tabindex="0" role="region" aria-label="Compiler symbol table"><table class="symbol-table" aria-label="Compiler symbols">
        <thead><tr><th scope="col">Entity</th><th scope="col">Field</th><th scope="col">Type</th><th scope="col">Constraints</th><th scope="col">Validations</th><th scope="col">Default</th><th scope="col">Line</th></tr></thead>
        <tbody>${rows}</tbody>
    </table></div>`;
}

// ═════════════════════════════════════════════════════════════
// RENDER: IR INSTRUCTIONS
// ═════════════════════════════════════════════════════════════

function isPreviewInstruction(inst) {
    return typeof inst?.op === 'string' && inst.op.trim();
}

function renderIR(ir, label) {
    const instructions = Array.isArray(ir?.instructions) ? ir.instructions : [];
    let html = '';
    instructions.forEach((inst, i) => {
        if (!isPreviewInstruction(inst)) return;
        const num = `<span class="ir-num">${(i + 1).toString().padStart(2, '0')}</span>`;
        if (inst.op === 'CREATE_ENTITY') {
            html += `<div class="ir-instruction">${num}<div class="ir-content"><span class="ir-op">CREATE_ENTITY</span> <span class="ir-entity">${escapeHtml(inst.entity)}</span></div></div>`;
        } else if (inst.op === 'ADD_FIELD') {
            const cStr = Array.isArray(inst.constraints) && inst.constraints.length > 0
                ? ` <span class="ir-constraint">[${escapeHtml(inst.constraints.join(', '))}]</span>`
                : '';
            const validations = formatPreviewValidations(inst.validations);
            const vStr = validations ? ` <span class="ir-validation">[${escapeHtml(validations)}]</span>` : '';
            let dStr = '';
            if (inst.defaultValue?.value !== undefined) {
                const defVal = typeof inst.defaultValue.value === 'string' ? `"${inst.defaultValue.value}"` : inst.defaultValue.value;
                dStr = ` <span class="ir-default">[DEFAULT ${escapeHtml(String(defVal))}]</span>`;
            }
            html += `<div class="ir-instruction">${num}<div class="ir-content"><span class="ir-op">ADD_FIELD</span> <span class="ir-entity">${escapeHtml(inst.entity)}</span>.<span class="ir-field">${escapeHtml(inst.field)}</span> <span class="ir-type">${escapeHtml(displayDataType(inst))}</span>${cStr}${vStr}${dStr}</div></div>`;
        } else if (inst.op === 'CREATE_RELATION') {
            html += `<div class="ir-instruction">${num}<div class="ir-content"><span class="ir-op">CREATE_RELATION</span> <span class="ir-entity">${escapeHtml(inst.sourceEntity)}</span> <span class="ir-field">${escapeHtml(inst.relationName)}</span> <span class="ir-entity">${escapeHtml(inst.targetEntity)}</span> <span class="ir-constraint">[${escapeHtml(inst.relationType)}]</span></div></div>`;
        } else {
            html += `<div class="ir-instruction">${num}<div class="ir-content"><span class="ir-op">${escapeHtml(inst.op)}</span></div></div>`;
        }
    });
    return html ? `<div class="ir-list">${html}</div>`
        : `<p class="output-placeholder">No ${label || 'IR'} to display.</p>`;
}

function renderOptimizedIR(data) {
    const instructions = data.optimizedIR?.instructions;
    if (!Array.isArray(instructions) || (instructions.length && !instructions.some(isPreviewInstruction))) {
        return renderIR(null, 'Optimized IR');
    }

    let html = '';

    const optimizations = optimizationEntries(data.optimizations);
    if (optimizations.length > 0) {
        const origCount = Array.isArray(data.ir?.instructions) ? data.ir.instructions.filter(isPreviewInstruction).length : '?';
        const optCount = instructions.filter(isPreviewInstruction).length;
        html += `<div class="ir-summary">✓ ${optimizations.length} ${optimizations.length === 1 ? 'optimization' : 'optimizations'} applied — instructions: ${origCount} → ${optCount}</div>`;
        optimizations.forEach(opt => {
            html += `<div class="ir-summary">${escapeHtml(opt.pass)}: ${escapeHtml(opt.description)}</div>`;
        });
    } else {
        html += '<div class="ir-summary">✓ No optimizations required — IR is already optimal</div>';
    }

    html += renderIR(data.optimizedIR, 'Optimized IR');
    return html;
}

// ═════════════════════════════════════════════════════════════
// RENDER: SQL
// ═════════════════════════════════════════════════════════════

const COPY_ICON_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <rect x="8" y="8" width="11" height="11" rx="2"></rect>
    <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"></path>
</svg>`;

const CHECK_ICON_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="m5 12 4 4L19 6"></path>
</svg>`;

const copyResetTimers = new WeakMap();
const pendingCopies = new WeakSet();

function renderCopyControl(label) {
    const safeLabel = escapeHtml(label);
    return `<button class="copy-control" type="button" data-copy-label="${safeLabel}" aria-label="Copy ${safeLabel}" title="Copy">
        ${COPY_ICON_SVG}
    </button><span class="copy-feedback sr-only" role="status"></span>`;
}

function resetCopyControl(button) {
    const timer = copyResetTimers.get(button);
    if (timer !== undefined) clearTimeout(timer);

    const label = button.dataset.copyLabel || 'generated code';
    button.classList.remove('copied', 'copy-failed');
    button.setAttribute('aria-label', `Copy ${label}`);
    button.setAttribute('title', 'Copy');
    button.innerHTML = COPY_ICON_SVG;
    const feedback = button.nextElementSibling;
    if (feedback?.classList.contains('copy-feedback')) feedback.textContent = '';
    copyResetTimers.delete(button);
}

function showCopyFeedback(button, state) {
    const existingTimer = copyResetTimers.get(button);
    if (existingTimer) clearTimeout(existingTimer);

    const label = button.dataset.copyLabel || 'generated code';
    if (state === 'copied') {
        button.classList.add('copied');
        button.classList.remove('copy-failed');
        button.setAttribute('aria-label', `Copied ${label}`);
        button.setAttribute('title', 'Copied');
        button.innerHTML = CHECK_ICON_SVG;
    } else {
        button.classList.add('copy-failed');
        button.classList.remove('copied');
        button.setAttribute('aria-label', `Copy failed for ${label}`);
        button.setAttribute('title', 'Copy failed');
        button.innerHTML = COPY_ICON_SVG;
    }

    const feedback = button.nextElementSibling;
    if (feedback?.classList.contains('copy-feedback')) {
        feedback.textContent = state === 'copied' ? `Copied ${label}` : `Copy failed for ${label}`;
    }
    copyResetTimers.set(button, setTimeout(() => resetCopyControl(button), 1300));
}

async function copyGeneratedCode(button) {
    if (button.disabled || pendingCopies.has(button)) return;
    const copyScope = button.closest('[data-copy-scope]');
    const source = copyScope && copyScope.querySelector('[data-copy-source]');
    if (!source) return;

    if (copyResetTimers.has(button)) resetCopyControl(button);
    pendingCopies.add(button);
    button.setAttribute('aria-disabled', 'true');
    try {
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
            throw new Error('Clipboard API unavailable');
        }
        await navigator.clipboard.writeText(source.textContent);
        showCopyFeedback(button, 'copied');
    } catch (error) {
        showCopyFeedback(button, 'failed');
    } finally {
        pendingCopies.delete(button);
        button.removeAttribute('aria-disabled');
    }
}

function renderSQL(files) {
    const sqlFile = findGeneratedFile(files, 'database/schema.sql');
    if (typeof sqlFile?.content !== 'string' || !sqlFile.content.trim()) {
        return '<p class="output-placeholder">No SQL generated.</p>';
    }

    const highlighted = highlightSQL(sqlFile.content).replace(/\r/g, '&#13;');
    return `<div class="generated-code-block" data-copy-scope>
        <div class="code-file-header">
            <span>${escapeHtml(sqlFile.path)}</span>
            <span class="code-file-actions">
                <span class="code-file-meta">Generated SQL</span>
                ${renderCopyControl(sqlFile.path)}
            </span>
        </div>
        <pre tabindex="0" role="region" aria-label="Generated SQL" data-copy-source>\n${highlighted}</pre>
    </div>`;
}

const SQL_KEYWORDS = new Set([
    'CREATE', 'TABLE', 'DROP', 'IF', 'EXISTS', 'NOT', 'NULL', 'TRUE', 'FALSE',
    'PRIMARY', 'KEY', 'AUTO_INCREMENT', 'UNIQUE', 'INSERT',
    'INTO', 'VALUES', 'SELECT', 'FROM', 'WHERE', 'UPDATE',
    'SET', 'DELETE', 'DEFAULT', 'DATABASE', 'USE',
    'FOREIGN', 'REFERENCES', 'CHECK', 'CASCADE', 'ON', 'AND', 'OR', 'IN', 'IS',
    'ALTER', 'ADD', 'COLUMN', 'CONSTRAINT', 'GENERATED', 'BY', 'AS', 'IDENTITY',
    'SEQUENCE', 'COLLATE', 'BETWEEN', 'INDEX', 'USING', 'BTREE', 'SESSION', 'CHARACTER', 'ENGINE', 'CHARSET'
]);
const SQL_TYPES = new Set(['INT', 'INTEGER', 'VARCHAR', 'CHAR', 'FLOAT', 'REAL', 'BOOLEAN', 'ENUM', 'TEXT', 'DATE', 'TIMESTAMP', 'TIMESTAMPTZ', 'DATETIME', 'UUID']);

function highlightSQL(sql) {
    // Tokenize original text once so keywords cannot rewrite strings or markup.
    const tokens = /(--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|\\[\s\S]|[^'\\])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\b[A-Z_][A-Z_0-9]*\b)/gi;
    let result = '', offset = 0;
    for (const match of sql.matchAll(tokens)) {
        result += escapeHtml(sql.slice(offset, match.index));
        const token = match[0];
        const upper = token.toUpperCase();
        const style = token.startsWith('--') || token.startsWith('/*') ? 'sql-comment'
            : SQL_KEYWORDS.has(upper) ? 'sql-keyword' : SQL_TYPES.has(upper) ? 'sql-type' : null;
        const escaped = escapeHtml(token);
        result += style ? `<span class="${style}">${escaped}</span>` : escaped;
        offset = match.index + token.length;
    }
    return result + escapeHtml(sql.slice(offset));
}

// ═════════════════════════════════════════════════════════════
// RENDER: API FILES
// ═════════════════════════════════════════════════════════════

function renderAPIFiles(files) {
    const apiFiles = Array.isArray(files) ? files.filter(file =>
        typeof file?.path === 'string' && file.path.trim() && typeof file.content === 'string'
        && file.path !== 'database/schema.sql' && file.path !== 'swagger.json'
    ) : [];

    if (apiFiles.length === 0) {
        return '<p class="output-placeholder">No API files generated.</p>';
    }

    return apiFiles.map((file, i) => {
        const contentId = `api-file-content-${i}`;
        return `<div class="api-file">
            <button class="api-file-header" type="button" aria-controls="${contentId}" aria-expanded="${i === 0 ? 'true' : 'false'}">
                <span>${escapeHtml(file.path)}</span>
                <span class="toggle-icon" aria-hidden="true">${i === 0 ? '▾' : '▸'}</span>
            </button>
            <div id="${contentId}" class="api-file-content${i === 0 ? ' expanded' : ''}" data-copy-scope${i === 0 ? '' : ' hidden'}>
                <div class="api-file-toolbar">
                    <span class="code-file-meta">Generated file</span>
                    ${renderCopyControl(file.path)}
                </div>
                <pre${/\.md$/i.test(file.path) ? ' class="api-file-markdown"' : ''} tabindex="0" role="region" aria-label="Generated file ${escapeHtml(file.path)}" data-copy-source>\n${escapeHtml(file.content).replace(/\r/g, '&#13;')}</pre>
            </div>
        </div>`;
    }).join('');
}

function toggleApiFile(headerEl) {
    const content = headerEl.nextElementSibling;
    const icon = headerEl.querySelector('.toggle-icon');
    const expanded = content.classList.toggle('expanded');
    content.hidden = !expanded;
    icon.textContent = expanded ? '▾' : '▸';
    headerEl.setAttribute('aria-expanded', String(expanded));
}
window.toggleApiFile = toggleApiFile;

// ═════════════════════════════════════════════════════════════
// RENDER: ENDPOINTS
// ═════════════════════════════════════════════════════════════

// OpenAPI owns the endpoint surface; preserve path order and use REST method order.
function renderEndpoints(files) {
    const { status, endpoints } = getGeneratedEndpointInfo(files);
    if (status === 'unreadable') return '<p class="output-placeholder">Unable to read generated endpoints.</p>';
    if (!endpoints.length) return '<p class="output-placeholder">No endpoints generated.</p>';

    return `<div class="endpoint-view">
        <p class="endpoint-count">${endpoints.length} generated ${endpoints.length === 1 ? 'endpoint' : 'endpoints'}</p>
        <ul class="endpoint-list" aria-label="Generated endpoints">${endpoints.map(endpoint => `
            <li class="endpoint-row">
                <span class="endpoint-method">${endpoint.method}</span>
                <code class="endpoint-path">${escapeHtml(endpoint.path)}</code>
            </li>`).join('')}
        </ul>
    </div>`;
}

// ═════════════════════════════════════════════════════════════
// RENDER: SWAGGER
// ═════════════════════════════════════════════════════════════

function renderSwagger(files) {
    const swaggerFile = findGeneratedFile(files, 'swagger.json');
    const raw = swaggerFile?.content;
    if (raw == null || (typeof raw === 'string' && !raw.trim())) {
        return '<p class="output-placeholder">No Swagger spec generated.</p>';
    }

    let content = raw;
    try {
        if (typeof content === 'string') {
            content = JSON.stringify(JSON.parse(content), null, 2);
        } else {
            content = JSON.stringify(content, null, 2);
        }
    } catch (e) {
        // use as-is
    }

    return `<div class="generated-code-block" data-copy-scope>
        <div class="code-file-header">
            <span>swagger.json</span>
            <span class="code-file-actions">
                <span class="code-file-meta">OpenAPI specification</span>
                ${renderCopyControl('swagger.json')}
            </span>
        </div>
        <pre tabindex="0" role="region" aria-label="OpenAPI specification" data-copy-source>\n${escapeHtml(content).replace(/\r/g, '&#13;')}</pre>
    </div>`;
}

// ═════════════════════════════════════════════════════════════
// UTILITY
// ═════════════════════════════════════════════════════════════

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// ═════════════════════════════════════════════════════════════
// CLEAR STATE (TASK 6)
// ═════════════════════════════════════════════════════════════

function invalidateCompilation(title, message) {
    targetRevision++;
    lastCompileResult = null;
    lastCompiledSource = null;
    lastCompiledTarget = null;
    liveOperations = [];
    invalidateLive();
    hideError();
    hideSummary();
    downloadSection.classList.remove('visible');
    resetAllStatus();
    resetOutputPanes(title, message);
}

function sourceChanged() {
    if (workspaceName) workspaceName.textContent = editor.value ? 'Modified source' : 'Untitled source';
    invalidateCompilation(editor.value ? 'Source changed' : 'No compilation yet', 'Write APIForge DSL and press Compile.');
    projectWorkspace?.changed();
}

function clearAll() {
    if (projectWorkspace && !projectWorkspace.canClear()) return;
    editor.value = '';
    sourceChanged();
    switchTab('tokens');
    editor.scrollTop = 0;
    editor.scrollLeft = 0;
    syncScroll();
}

// ═════════════════════════════════════════════════════════════
// COMPILE (TASK 1, 2, 3, 5, 6)
// ═════════════════════════════════════════════════════════════

class InvalidCompilerResponse extends Error {}

async function readCompilerResponse(response) {
    const data = await response.json().catch(error => {
        if (error instanceof SyntaxError) throw new InvalidCompilerResponse('Invalid compiler response.');
        throw error;
    });
    if (typeof data?.success !== 'boolean'
        || (data.success && (!response.ok || !Array.isArray(data.generatedFiles)
            || (data.tokens != null && !Array.isArray(data.tokens))
            || data.generatedFiles.some(file => typeof file?.path !== 'string' || !file.path.trim()
                || typeof file.content !== 'string')))) {
        throw new InvalidCompilerResponse('Invalid compiler response.');
    }
    return data;
}

async function compile() {
    if (isCompiling) return;
    invalidateLive();
    lastCompiledSource = null; lastCompiledTarget = null; liveOperations = [];
    const source = editor.value;
    const target = selectedTarget;
    const revision = ++targetRevision;
    outputContent?.setAttribute('aria-busy', 'true');

    // Reset previous UI state
    hideError();
    hideSummary();
    resetAllStatus();
    lastCompileResult = null;
    downloadSection.classList.remove('visible');
    resetOutputPanes('Compilation running', 'Results will appear when the compiler responds.');

    // Show loading
    isCompiling = true;
    compileBtn.disabled = true;
    compileBtn.setAttribute('aria-busy', 'true');
    compileBtn.classList.add('loading');
    compileBtn.querySelector('.button-icon').textContent = '◌';
    compileBtn.querySelector('.button-label').textContent = 'Compiling';
    if (pipelineState) pipelineState.textContent = 'Compilation running';

    try {
        const response = await fetch('/api/compile', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source, target })
        });

        const data = await readCompilerResponse(response);
        // Reject obsolete results even when source/target changed away and back.
        if (revision !== targetRevision || source !== editor.value || target !== selectedTarget) return;
        setCompilerAvailability(true);

        // Update phase statuses
        applyPhaseStatuses(data.phases, data.success, data.phase, data.phaseStates);

        if (data.success) {
            // ── Render compilation summary & output tabs ──
            renderSummary(data, target);

            document.getElementById('output-tokens').innerHTML = renderTokens(data.tokens);
            document.getElementById('output-ast').innerHTML = renderAST(data.ast);
            document.getElementById('output-diagram').innerHTML = renderSchemaDiagram(data.ast);
            document.getElementById('output-symboltable').innerHTML = renderSymbolTable(data.symbolTable);
            document.getElementById('output-ir').innerHTML = renderIR(data.ir, 'IR');
            document.getElementById('output-optimized-ir').innerHTML = renderOptimizedIR(data);
            document.getElementById('output-sql').innerHTML = renderSQL(data.generatedFiles);
            document.getElementById('output-endpoints').innerHTML = renderEndpoints(data.generatedFiles);
            document.getElementById('output-api').innerHTML = renderAPIFiles(data.generatedFiles);
            document.getElementById('output-swagger').innerHTML = renderSwagger(data.generatedFiles);

            captureLiveCompilation(data, source, target);
            lastCompileResult = data;
            downloadSection.classList.toggle('visible', data.generatedFiles.length > 0);

            // Switch to tokens tab
            switchTab('tokens');
        } else {
            // ── Error occurred ──
            hideSummary();
            showError(data.phase || 'unknown', compilerErrors(data));
            resetOutputPanes(
                `Unavailable after ${formatPhaseName(data.phase || 'compiler')} failure`,
                'This output was not produced because compilation stopped earlier.'
            );

            // Still render partial results if available
            if (data.tokens) {
                document.getElementById('output-tokens').innerHTML = renderTokens(data.tokens);
            }
            if (data.ast) {
                document.getElementById('output-ast').innerHTML = renderAST(data.ast);
                const semanticSucceeded = data.phaseStates
                    ? data.phaseStates.semantic === 'succeeded'
                    : data.phases?.semantic === true;
                if (semanticSucceeded) {
                    document.getElementById('output-diagram').innerHTML = renderSchemaDiagram(data.ast);
                }
            }
            if (data.symbolTable) {
                document.getElementById('output-symboltable').innerHTML = renderSymbolTable(data.symbolTable);
            }
            if (data.ir) {
                document.getElementById('output-ir').innerHTML = renderIR(data.ir, 'IR');
            }
            if (data.optimizedIR) {
                document.getElementById('output-optimized-ir').innerHTML = renderOptimizedIR(data);
            }
        }
    } catch (err) {
        if (revision !== targetRevision || source !== editor.value || target !== selectedTarget) return;
        setCompilerAvailability(false);
        hideSummary();
        const invalidResponse = err instanceof InvalidCompilerResponse;
        const message = invalidResponse
            ? 'The compiler returned an invalid response. Try compiling again.'
            : 'Failed to connect to the compiler server. Make sure it is running.';
        showError(invalidResponse ? 'compiler' : 'network', [{ message }]);
        resetOutputPanes('Compiler unavailable', message);
        if (pipelineState) pipelineState.textContent = 'Compiler unavailable';
    } finally {
        isCompiling = false;
        compileBtn.disabled = false;
        compileBtn.removeAttribute('aria-busy');
        outputContent?.removeAttribute('aria-busy');
        compileBtn.classList.remove('loading');
        compileBtn.querySelector('.button-icon').textContent = '▶';
        compileBtn.querySelector('.button-label').textContent = 'Compile';
    }
}

// ═════════════════════════════════════════════════════════════
// DOWNLOAD
// ═════════════════════════════════════════════════════════════

function createZip(files) {
    if (files.length >= 0xFFFF) throw new RangeError('ZIP64 entry counts are unsupported.');
    const maxZip32Value = 0xFFFFFFFF;
    const enc = new TextEncoder();
    const parts = [];
    const cdEntries = [];
    const entryNames = new Set();
    let offset = 0;

    for (const f of files) {
        // TextEncoder replaces lone surrogates, so check uniqueness using those same names.
        const name = f.path.replace(/^\//, '').toWellFormed();
        if (!name || entryNames.has(name)) throw new RangeError('ZIP entries require distinct nonempty names.');
        entryNames.add(name);
        const nameBytes = enc.encode(name);
        if (nameBytes.length > 0xFFFF) throw new RangeError('ZIP filename exceeds 65535 UTF-8 bytes.');
        const dataBytes = enc.encode(f.content);
        const size = dataBytes.length;
        if (offset + 30 + nameBytes.length + size >= maxZip32Value) {
            throw new RangeError('ZIP64 file sizes and offsets are unsupported.');
        }
        const crc = zipCrc32(dataBytes);

        const lh = new Uint8Array(30 + nameBytes.length);
        const lhView = new DataView(lh.buffer);
        lhView.setUint32(0, 0x04034b50, true);
        lhView.setUint16(4, 20, true);
        lhView.setUint16(6, 0x0800, true);
        lhView.setUint16(8, 0, true);
        lhView.setUint16(10, 0, true);
        lhView.setUint16(12, 0x0021, true); // 1980-01-01, earliest DOS date
        lhView.setUint32(14, crc, true);
        lhView.setUint32(18, size, true);
        lhView.setUint32(22, size, true);
        lhView.setUint16(26, nameBytes.length, true);
        lhView.setUint16(28, 0, true);
        lh.set(nameBytes, 30);

        parts.push(lh);
        parts.push(dataBytes);

        const cd = new Uint8Array(46 + nameBytes.length);
        const cdView = new DataView(cd.buffer);
        cdView.setUint32(0, 0x02014b50, true);
        cdView.setUint16(4, 20, true);
        cdView.setUint16(6, 20, true);
        cdView.setUint16(8, 0x0800, true);
        cdView.setUint16(10, 0, true);
        cdView.setUint16(12, 0, true);
        cdView.setUint16(14, 0x0021, true); // Match the local header date
        cdView.setUint32(16, crc, true);
        cdView.setUint32(20, size, true);
        cdView.setUint32(24, size, true);
        cdView.setUint16(28, nameBytes.length, true);
        cdView.setUint16(30, 0, true);
        cdView.setUint16(32, 0, true);
        cdView.setUint16(34, 0, true);
        cdView.setUint16(36, 0, true);
        cdView.setUint32(38, 0, true);
        cdView.setUint32(42, offset, true);
        cd.set(nameBytes, 46);
        cdEntries.push(cd);

        offset += lh.length + dataBytes.length;
    }

    const cdOffset = offset;
    let cdSize = 0;
    for (const cd of cdEntries) {
        parts.push(cd);
        cdSize += cd.length;
    }

    if (cdOffset + cdSize >= maxZip32Value) throw new RangeError('ZIP64 central directory offsets are unsupported.');

    const eocd = new Uint8Array(22);
    const eocdView = new DataView(eocd.buffer);
    eocdView.setUint32(0, 0x06054b50, true);
    eocdView.setUint16(4, 0, true);
    eocdView.setUint16(6, 0, true);
    eocdView.setUint16(8, files.length, true);
    eocdView.setUint16(10, files.length, true);
    eocdView.setUint32(12, cdSize, true);
    eocdView.setUint32(16, cdOffset, true);
    eocdView.setUint16(20, 0, true);
    parts.push(eocd);

    return new Blob(parts, { type: 'application/zip' });
}

const zipCrcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = ((c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1));
        }
        table[n] = c;
    }
    return table;
})();

function zipCrc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
        crc = (crc >>> 8) ^ zipCrcTable[(crc ^ bytes[i]) & 0xFF];
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    try {
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.click();
    } finally {
        // Let the browser consume the URL before releasing it.
        setTimeout(() => URL.revokeObjectURL(url), 0);
    }
}

function downloadProject() {
    const files = lastCompileResult?.generatedFiles;
    if (!Array.isArray(files) || !files.length) return;

    try {
        downloadBlob(createZip(files), 'apiforge-project.zip');
    } catch (e) {
        const divider = '='.repeat(60);
        const parts = files.flatMap(file => [
            `${divider}\nFILE: ${file.path}\n${divider}\n\n`,
            file.content,
            '\n\n'
        ]);
        const blob = new Blob(parts, { type: 'text/plain' });
        downloadBlob(blob, 'apiforge-generated-project.txt');
    }
}

// ═════════════════════════════════════════════════════════════
// EVENT LISTENERS
// ═════════════════════════════════════════════════════════════

function indentEditor(event) {
    if (event.isComposing || event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const { scrollTop, scrollLeft } = editor;
    editor.value = editor.value.substring(0, start) + '    ' + editor.value.substring(end);
    editor.selectionStart = editor.selectionEnd = start + 4;
    editor.scrollTop = scrollTop;
    editor.scrollLeft = scrollLeft;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
}

document.addEventListener('DOMContentLoaded', () => {
    // Editor event listeners
    editor.addEventListener('input', sourceChanged);

    window.addEventListener('pagehide', () => {
        if (liveSessionId || liveState === 'Starting…') invalidateLive('', true);
    });

    editor.addEventListener('scroll', syncScroll);

    // Buttons
    compileBtn.addEventListener('click', compile);
    clearBtn.addEventListener('click', clearAll);
    downloadBtn.addEventListener('click', downloadProject);
    targetButtons.forEach(button => {
        button.addEventListener('click', () => selectTarget(button.dataset.target));
    });

    // Tab switching
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const tabId = btn.getAttribute('data-tab');
            if (tabId) switchTab(tabId);
        });
        btn.addEventListener('keydown', (event) => {
            if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const tabs = Array.from(document.querySelectorAll('.tab-btn'));
            const current = tabs.indexOf(btn);
            let target = current;
            if (event.key === 'ArrowRight') target = (current + 1) % tabs.length;
            if (event.key === 'ArrowLeft') target = (current - 1 + tabs.length) % tabs.length;
            if (event.key === 'Home') target = 0;
            if (event.key === 'End') target = tabs.length - 1;
            switchTab(tabs[target].getAttribute('data-tab'));
            tabs[target].focus();
        });
    });

    document.getElementById('output-api').addEventListener('click', (event) => {
        const header = event.target.closest('.api-file-header');
        if (header) toggleApiFile(header);
    });

    document.querySelector('.output-content').addEventListener('click', (event) => {
        const copyControl = event.target.closest('.copy-control');
        if (copyControl) copyGeneratedCode(copyControl);
    });

    // Clickable status bar phases
    setupPhaseClickHandlers();

    // Tab indents. Shift+Tab keeps the browser's backward focus navigation.
    editor.addEventListener('keydown', indentEditor);

    // Ctrl+Enter / Cmd+Enter to compile
    editor.addEventListener('keydown', (e) => {
        if (!e.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            if (!e.repeat) compile();
        }
    });

    // Start with an immediately editable, empty workspace.
    clearAll();

    projectWorkspace = APIForgeProjects.start({
        editor, workspaceName, getTarget: () => selectedTarget,
        restore(source, target) {
            editor.value = source;
            selectTarget(target);
            sourceChanged();
            switchTab('tokens');
            editor.scrollTop = editor.scrollLeft = 0;
            syncScroll();
        }
    });
    APIForgePersistent.start(projectWorkspace);

});
