const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createDiagnostic } = require('../src/utils/diagnostics');
const { sourceFrame } = require('../src/utils/source-frame');
const { levenshtein, formatUserFacingError } = require('../src/utils/errors');
function browser(overrides = {}) {
    const context = vm.createContext({
        document: { getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
        window: { addEventListener() {} }, navigator: {}, TextEncoder, Blob,
        setTimeout: () => 1, clearTimeout() {}, ...overrides
    });
    vm.runInContext(fs.readFileSync(require.resolve('../frontend/app.js'), 'utf8'), context);
    return context;
}

test('diagnostic lookup rejects Object prototype names', () => {
    for (const [phase, symbol] of [['semantic', 'toString'], ['semantic', 'constructor'], ['__proto__', 'toString']]) {
        assert.throws(() => createDiagnostic(phase, symbol, 'bad'), /Unregistered diagnostic/);
    }
    assert.equal(createDiagnostic('semantic', 'MISSING_ENTITY_DECLARATION', 'bad').code, 'SEM001');
});

test('edit distance stays symmetric for strongly unequal input lengths', () => {
    const long = 'a'.repeat(100000);
    assert.equal(levenshtein('a', long), 99999);
    assert.equal(levenshtein(long, 'a'), 99999);
    assert.equal(levenshtein('kitten', 'sitting'), 3);
});

test('source excerpts return no frame for missing locations', () => {
    assert.deepEqual(sourceFrame('source', undefined), []);
    assert.deepEqual(sourceFrame('source', null), []);
    assert.equal(sourceFrame('source', {line: 1, column: 1})[0].pointer, '^');
});

test('user error formatting consistently returns text', () => {
    assert.equal(formatUserFacingError({message: 42}), '42');
    assert.equal(formatUserFacingError({userMessage: 17}), '17');
    assert.equal(formatUserFacingError(new Error('Semantic Error: invalid')), 'invalid');
    assert.equal(formatUserFacingError({ userMessage: '  ', message: 'Semantic Error: invalid' }), 'invalid');
    assert.equal(formatUserFacingError({ userMessage: false, message: 'Fallback' }), 'Fallback');
});

test('SQL highlighting preserves literals, quoted identifiers and comments', () => {
    const app = browser();
    const sql = "SELECT 'DEFAULT -- literal', `TABLE`, \"CREATE\"; -- INT CREATE\n/* TABLE */";
    const html = app.highlightSQL(sql);
    assert.ok(html.includes("'DEFAULT -- literal'"));
    assert.ok(html.includes('`TABLE`'));
    assert.ok(html.includes('<span class="sql-comment">-- INT CREATE</span>'));
    assert.ok(html.includes('<span class="sql-keyword">SELECT</span>'));
});

test('SQL pane selects schema even when another SQL file appears first', () => {
    const html = browser().renderSQL([{path:'notes.sql',content:'wrong'}, {path:'database/schema.sql',content:'CREATE TABLE Item'}]);
    assert.ok(html.includes('database/schema.sql'));
    assert.ok(!html.includes('wrong'));
});

test('Swagger pane ignores suffix lookalikes', () => {
    const html = browser().renderSwagger([{path:'old-swagger.json',content:'wrong'}, {path:'swagger.json',content:'{"openapi":"3.0.0"}'}]);
    assert.ok(html.includes('3.0.0'));
    assert.ok(!html.includes('wrong'));
});

test('pending clipboard write blocks duplicate writes and reenables the button', async () => {
    let resolve, calls = 0;
    const app = browser({navigator: {clipboard: {writeText() {calls++; return new Promise(r => { resolve = r; });}}}});
    const button = {disabled:false, closest: () => ({querySelector: () => ({textContent:'exact'})}),
        dataset:{}, classList:{add(){},remove(){}}, setAttribute(){}, removeAttribute(){}};
    const first = app.copyGeneratedCode(button);
    await app.copyGeneratedCode(button);
    assert.equal(calls, 1);
    resolve(); await first;
    assert.equal(button.disabled, false);
});

test('copying again retires the previous success label while the write is pending', async () => {
    let resolveWrite;
    const cleared = [];
    const attributes = {};
    const app = browser({
        navigator: {clipboard:{writeText: () => new Promise(resolve => { resolveWrite = resolve; })}},
        setTimeout: () => 42,
        clearTimeout: timer => cleared.push(timer)
    });
    const button = {
        disabled:false, closest: () => ({querySelector: () => ({textContent:'exact'})}),
        dataset:{copyLabel:'schema.sql'}, classList:{add(){},remove(){}},
        setAttribute(name, value) { attributes[name] = value; },
        removeAttribute(name) { delete attributes[name]; }
    };
    app.showCopyFeedback(button, 'copied');
    const pending = app.copyGeneratedCode(button);
    assert.deepEqual(cleared, [42]);
    assert.equal(attributes['aria-label'], 'Copy schema.sql');
    assert.equal(button.disabled, false);
    assert.equal(attributes['aria-disabled'], 'true');
    resolveWrite();
    await pending;
    assert.equal(attributes['aria-label'], 'Copied schema.sql');
    assert.equal(attributes['aria-disabled'], undefined);
});

test('Unicode ZIP names carry UTF8 flags in local and central headers', async () => {
    const bytes = new Uint8Array(await browser().createZip([{path:'é.txt',content:'hello'}]).arrayBuffer());
    const view = new DataView(bytes.buffer);
    assert.equal(view.getUint16(6,true), 0x0800);
    const end = bytes.length - 22, central = view.getUint32(end+16,true);
    assert.equal(view.getUint16(central+8,true), 0x0800);
    assert.equal(new TextDecoder().decode(bytes.slice(30,36)), 'é.txt');
});

test('ZIP timestamps use a valid matching DOS calendar date', async () => {
    const bytes = new Uint8Array(await browser().createZip([{path:'file.txt',content:'hello'}]).arrayBuffer());
    const view = new DataView(bytes.buffer), central = view.getUint32(bytes.length-6,true);
    assert.equal(view.getUint16(12,true), 0x0021);
    assert.equal(view.getUint16(central+14,true), 0x0021);
});

test('copy failure replaces a previous success checkmark', () => {
    const app = browser();
    const button = {dataset:{}, classList:{add(){},remove(){}}, setAttribute(){}};
    app.showCopyFeedback(button, 'copied');
    const success = button.innerHTML;
    app.showCopyFeedback(button, 'failed');
    assert.notEqual(button.innerHTML, success);
    assert.ok(button.innerHTML.includes('<rect'));
});

test('ZIP refuses the reserved ZIP64 entry count before encoding files', () => {
    const app = browser();
    assert.throws(() => app.createZip(new Array(65535)), /ZIP64 entry counts/);
    assert.throws(() => app.createZip(new Array(65536)), /ZIP64 entry counts/);
    assert.ok(app.createZip([]).size > 0);
});

test('ZIP filename limits count UTF8 bytes and preserve the boundary', async () => {
    const app = browser();
    assert.throws(() => app.createZip([{path:'é'.repeat(32768), content:''}]), /filename exceeds/);
    const bytes = new Uint8Array(await app.createZip([{path:'a'.repeat(65535),content:''}]).arrayBuffer());
    assert.equal(new DataView(bytes.buffer).getUint16(26,true), 65535);
});

test('reused edit distance rows agree with an independent full matrix', () => {
    function distance(a,b) {
        const matrix = Array.from({length:a.length+1}, (_,i) => [i]);
        matrix[0] = Array.from({length:b.length+1}, (_,i) => i);
        for(let i=1;i<=a.length;i++) for(let j=1;j<=b.length;j++) {
            matrix[i][j] = Math.min(matrix[i-1][j]+1,matrix[i][j-1]+1,matrix[i-1][j-1]+Number(a[i-1]!==b[j-1]));
        }
        return matrix[a.length][b.length];
    }
    const words = ['', 'a', 'ab', 'ba', 'aaa', 'STRING', 'STRIMG', 'kitten', 'sitting', 'é'];
    for(const a of words) for(const b of words) assert.equal(levenshtein(a,b), distance(a,b));
});

test('suggestions retain ordering and threshold behavior with length pruning', () => {
    const {suggestClosest} = require('../src/utils/errors');
    for(const word of ['STRIMG','INT','a'.repeat(200)]) {
        const candidates = ['STRING','INT','FLOAT','a'.repeat(200)];
        for(const threshold of [0,1,2,Infinity]) {
            const ranked = candidates.map((candidate,index) => ({candidate,index,distance:levenshtein(word,candidate)}))
                .sort((a,b) => a.distance-b.distance || a.index-b.index);
            assert.equal(suggestClosest(word,candidates,threshold), ranked[0].distance<=threshold?ranked[0].candidate:null);
        }
    }
    assert.equal(suggestClosest('ab',['ac','ad'],1), 'ac');
    assert.equal(suggestClosest('ab',['ac','abcdef','ab','cd'],2), 'ab');
    assert.equal(suggestClosest('ab',['ab','ac'],-1), null);
    assert.equal(suggestClosest('ab',['a'.repeat(1000000)],2), null);
});

test('formatted locations use the same positive integer contract as excerpts', () => {
    const {formatDiagnostic} = require('../src/utils/source-frame');
    const diagnostic = {code:'INT001',message:'test',line:-1,column:3};
    assert.equal(formatDiagnostic('abc',diagnostic), 'INT001: test');
    assert.ok(!formatDiagnostic('abc',{...diagnostic,line:1,column:-2}).includes('column'));
    assert.ok(formatDiagnostic('abc',{...diagnostic,line:1,column:2}).includes('line 1, column 2'));
});

test('SQL preview highlights the types emitted by PostgreSQL schema generation', () => {
    const html = browser().highlightSQL('INTEGER REAL TIMESTAMPTZ(0) UUID "UUID"');
    for (const type of ['INTEGER', 'REAL', 'TIMESTAMPTZ', 'UUID']) {
        assert.ok(html.includes('<span class="sql-type">' + type + '</span>'));
    }
    assert.ok(html.endsWith('&quot;UUID&quot;'));
});

test('API preview shows its empty state when SQL and OpenAPI own every file', () => {
    const html = browser().renderAPIFiles([
        { path: 'database/schema.sql', content: 'CREATE TABLE example (id INT);' },
        { path: 'swagger.json', content: '{}' }
    ]);
    assert.match(html, /No API files generated/);
});

test('download URLs remain valid until the browser can start the download', () => {
    const events = [];
    let release;
    const link = { click() { events.push(['click', this.href, this.download]); } };
    const app = browser({
        document: { getElementById: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: () => link },
        URL: { createObjectURL: () => 'blob:project', revokeObjectURL: url => events.push(['revoke', url]) },
        setTimeout: callback => { release = callback; }
    });
    app.downloadBlob(new Blob(['example']), 'project.zip');
    assert.deepEqual(events, [['click', 'blob:project', 'project.zip']]);
    release();
    assert.deepEqual(events[1], ['revoke', 'blob:project']);
});

test('a failing ZIP download keeps fallback file content and ordering', async () => {
    const app = browser();
    const divider = '='.repeat(60);
    vm.runInContext(`lastCompileResult = { generatedFiles: [{path:'first.js',content:'a'}, {path:'second.sql',content:'b'}] }`, app);
    app.createZip = () => { throw new RangeError('ZIP unavailable'); };
    let downloaded;
    app.downloadBlob = (blob, name) => { downloaded = { blob, name }; };
    app.downloadProject();
    assert.equal(downloaded.name, 'apiforge-generated-project.txt');
    assert.equal(await downloaded.blob.text(),
        `${divider}\nFILE: first.js\n${divider}\n\na\n\n${divider}\nFILE: second.sql\n${divider}\n\nb\n\n`);
});

test('an empty diagnostics array still displays legacy or fallback compiler errors', () => {
    const app = browser();
    const errors = [{ message: 'Legacy compiler error' }];
    assert.equal(app.compilerErrors({ diagnostics: [], errors })[0], errors[0]);
    assert.equal(app.compilerErrors({ diagnostics: [], errors: [] })[0].message, 'Unknown compilation error.');
    const diagnostic = { message: 'Structured error' };
    assert.equal(app.compilerErrors({ diagnostics: [diagnostic], errors })[0].diagnostic, diagnostic);
    assert.equal(app.compilerErrors({ errors: [{ message: '  ' }, {}], error: 'Fallback detail.' })[0].message, 'Fallback detail.');
    assert.equal(app.compilerErrorMessage({ userMessage: ' ', message: 'Legacy detail.' }), 'Legacy detail.');
    assert.equal(app.compilerErrorMessage({ message: 0 }), '0');
});

test('the editor indents on plain Tab and lets Shift+Tab navigate away', () => {
    const inputEvents = [];
    const editor = { value: 'abc', selectionStart: 1, selectionEnd: 2, dispatchEvent(event) { inputEvents.push(event); } };
    const app = browser({
        document: { getElementById: id => id === 'dsl-editor' ? editor : null, querySelectorAll: () => [], addEventListener() {} },
        Event
    });
    for (const modifier of ['shiftKey', 'ctrlKey', 'metaKey', 'altKey', 'isComposing']) {
        app.indentEditor({ key: 'Tab', [modifier]: true, preventDefault: () => assert.fail('Modifier intercepted') });
        assert.equal(editor.value, 'abc');
    }
    let prevented = false;
    app.indentEditor({ key: 'Tab', preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(editor.value, 'a    c');
    assert.equal(editor.selectionStart, 5);
    assert.equal(inputEvents.length, 1);
    assert.equal(inputEvents[0].type, 'input');
    assert.equal(inputEvents[0].bubbles, true);
});

test('unknown compiler targets do not invalidate the current workspace', () => {
    const app = browser();
    app.invalidateCompilation = () => assert.fail('Unknown target invalidated the workspace');
    app.selectTarget('sqlite');
    app.selectTarget('constructor');
    assert.equal(vm.runInContext('selectedTarget', app), 'mysql');
});

test('an unavailable output tab keeps the currently selected output visible', () => {
    const app = browser({
        document: {
            getElementById: () => null,
            querySelectorAll: selector => selector === '.target-option' ? [] : assert.fail('Existing tabs should stay active'),
            addEventListener() {}
        }
    });
    app.switchTab('missing');
});

test('the Live API builder uses the same OpenAPI operations as the Endpoints pane', () => {
    const app = browser();
    const generatedFiles = [{ path: 'swagger.json', content: JSON.stringify({ paths: {
        invalid: { get: {} }, '/items': { parameters: [], post: { requestBody: {} }, get: [] }
    } }) }];
    app.captureLiveCompilation({ generatedFiles }, '', 'mysql');
    assert.equal(vm.runInContext('liveOperations.map(entry => entry.method + " " + entry.path).join(",")', app), 'POST /items');
    assert.equal(vm.runInContext('Boolean(liveOperations[0].operation.requestBody)', app), true);
});

test('repeated Live API path parameters share a single input', () => {
    const parameters = {};
    const nodes = { 'live-parameters': parameters, 'live-body-control': {}, 'live-body': {} };
    const app = browser({ document: { getElementById: id => nodes[id], querySelectorAll: () => [], addEventListener() {} } });
    vm.runInContext("liveOperations = [{path:'/items/{id}/related/{id}',operation:{}}]", app);
    app.renderLiveParameters();
    assert.equal((parameters.innerHTML.match(/data-live-param="id"/g) || []).length, 1);
});

test('editor errors use valid integer coordinates and render legacy numeric messages', () => {
    const editor = { value: 'abc' };
    const errorPanel = { classList: { add() {} } };
    const app = browser({
        document: {
            getElementById: id => ({ 'dsl-editor': editor, 'error-panel': errorPanel, 'line-numbers': {} })[id],
            querySelectorAll: () => [], addEventListener() {}
        },
        APIForgeSourceFrame: { sourceFrame }
    });
    app.showError('parser', [{ diagnostic: { phase: 'parser', line: -1, column: 4, message: 'Invalid' } }, { message: 42 }]);
    assert.doesNotMatch(errorPanel.innerHTML, /Line -1/);
    assert.match(errorPanel.innerHTML, />42</);
    app.showError('parser', [{ message: 'Syntax Error at line 1, column 2: Unexpected token' }]);
    assert.match(errorPanel.innerHTML, /Line 1, Column 2/);
    app.showError('parser', [{ message: 'Pipeline 1 failed while loading the schema' }]);
    assert.doesNotMatch(errorPanel.innerHTML, /class="error-location">Line 1/);
    assert.doesNotMatch(errorPanel.innerHTML, /class="error-excerpt"/);
    app.showError('parser', [{ message: `Syntax Error at line 1, column ${'9'.repeat(400)}: Invalid value` }]);
    assert.match(errorPanel.innerHTML, /class="error-location">Line 1</);
    assert.doesNotMatch(errorPanel.innerHTML, /Infinity/);
    app.showError('parser', [{ diagnostic: { phase: '', message: 'Unexpected token' } }]);
    assert.match(errorPanel.innerHTML, /class="error-phase-title">Parser error/);
});

test('compiler responses preserve HTTP diagnostics and reject invalid response shapes', async () => {
    const app = browser();
    for (const data of [null, {}, { success: 'false' }, { success: true }]) {
        await assert.rejects(app.readCompilerResponse({ ok: false, json: async () => data }), /Invalid compiler response/);
    }
    const interrupted = new TypeError('Connection lost during response');
    await assert.rejects(app.readCompilerResponse({ ok: true, json: async () => { throw interrupted; } }), error => error === interrupted);
    await assert.rejects(app.readCompilerResponse({ ok: true, json: async () => { throw vm.runInContext("new SyntaxError()", app); } }), /Invalid compiler response/);
    const failure = { success: false, diagnostics: [] };
    assert.equal(await app.readCompilerResponse({ ok: false, json: async () => failure }), failure);
    await assert.rejects(
        app.readCompilerResponse({ ok: true, json: async () => ({ success: true }) }),
        /Invalid compiler response/
    );
    for (const generatedFiles of [[null], [{ path: 'schema.sql' }], [{ path: 42, content: '' }], [{ path: '  ', content: '' }]]) {
        await assert.rejects(
            app.readCompilerResponse({ ok: true, json: async () => ({ success: true, generatedFiles }) }),
            /Invalid compiler response/
        );
    }
    await assert.rejects(
        app.readCompilerResponse({ ok: true, json: async () => ({ success: true, generatedFiles: [], tokens: {} }) }),
        /Invalid compiler response/
    );
    const success = { success: true, generatedFiles: [] };
    assert.equal(await app.readCompilerResponse({ ok: true, json: async () => success }), success);
});

test('invalid Live API response bodies use a stable error and typed failures keep their code', async () => {
    let response;
    const app = browser({ fetch: async () => response });
    for (const json of [async () => null, async () => ({ success: 'true' }), async () => { throw new SyntaxError(); }]) {
        response = { ok: true, json };
        await assert.rejects(app.liveCall('start', {}), { message: 'Live API request failed.' });
    }
    response = { ok: false, json: async () => ({ success: false, code: 'LIVE_DISABLED', error: 'Disabled.' }) };
    await assert.rejects(app.liveCall('start', {}), { message: 'Disabled.', code: 'LIVE_DISABLED' });
    response = { ok: false, json: async () => ({ success: false, code: 'LIVE_DISABLED', error: ' \t ' }) };
    await assert.rejects(app.liveCall('start', {}), { message: 'Live API request failed.', code: 'LIVE_DISABLED' });
});

test('compiler failures can display a top-level error without diagnostic arrays', () => {
    const app = browser();
    assert.equal(app.compilerErrors({ diagnostics: 'bad', errors: 'bad', error: 'Compiler busy.' })[0].message, 'Compiler busy.');
    assert.equal(app.compilerErrors({ error: '   ' })[0].message, 'Unknown compilation error.');
    assert.equal(app.compilerErrors({ diagnostics: [null, {}], errors: [null], error: 'Try again.' })[0].message, 'Try again.');
    assert.equal(app.compilerErrors({ diagnostics: [null, { message: 'Valid diagnostic' }] }).length, 1);
    assert.equal(app.compilerErrors({ diagnostics: [{ message: '  ' }], errors: [{ message: 'Legacy detail' }] })[0].message, 'Legacy detail');
});

test('invalidating a compilation refreshes editor decorations only once', () => {
    let refreshes = 0;
    const nodes = {
        'dsl-editor': {value:'ENTITY Item', scrollTop:0},
        'line-numbers': {set innerHTML(_) {refreshes++;}},
        'error-panel': {classList:{remove(){}}},
        'download-section': {classList:{remove(){}}}
    };
    const app = browser({
        document: { getElementById: id => nodes[id], querySelectorAll: () => [], addEventListener() {} }
    });
    app.invalidateCompilation('Source changed', 'Compile to refresh');
    assert.equal(refreshes, 1);
});

test('refreshing the editor line numbers and highlights restores the editor scroll position', () => {
    const editor = { value: 'ENTITY Task\nid INT\n', scrollTop: 24, scrollLeft: 18 };
    const gutter = { set innerHTML(value) { this.markup = value; this.scrollTop = 0; } };
    const backdrop = { scrollTop: 0, scrollLeft: 0 };
    const highlights = { set innerHTML(value) { this.markup = value; backdrop.scrollTop = 0; } };
    const nodes = { 'dsl-editor': editor, 'line-numbers': gutter, 'editor-backdrop': backdrop, 'editor-highlights': highlights };
    const app = browser({
        document: { getElementById: id => nodes[id], querySelectorAll: () => [], addEventListener() {} }
    });
    app.updateEditorDecorations();
    assert.match(gutter.markup, /data-line="3"/);
    assert.deepEqual([gutter.scrollTop, backdrop.scrollTop, backdrop.scrollLeft], [24, 24, 18]);
});


test('IR constraints are escaped before entering the compiler preview', () => {
    const html = browser().renderIR({ instructions: [{
        op: 'ADD_FIELD', entity: 'User', field: 'name', dataType: 'STRING',
        constraints: ['REQUIRED', '<img src=x onerror=alert(1)>']
    }] }, 'IR');
    assert.match(html, /REQUIRED, &lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(html, /<img/);
});

test('API files keeps files whose names resemble the dedicated previews', () => {
    const html = browser().renderAPIFiles([
        { path: 'database/schema.sql', content: 'canonical schema' },
        { path: 'swagger.json', content: 'canonical spec' },
        { path: 'database/setup.sql', content: 'setup script' },
        { path: 'docs/draft-swagger.json', content: 'draft spec' }
    ]);
    assert.match(html, /database\/setup\.sql/);
    assert.match(html, /docs\/draft-swagger\.json/);
    assert.doesNotMatch(html, /canonical schema|canonical spec/);
});

test('AST previews preserve angle brackets and ampersands in constraint text', () => {
    const ast = { entities: [{ name: 'Example', line: 1, fields: [{
        name: 'value', dataType: 'STRING', constraints: ['A < B & C']
    }] }] };
    assert.match(browser().renderAST(ast), /A &lt; B &amp; C/);
});

test('AST previews retain entities with unavailable field or relationship lists', () => {
    const app = browser();
    assert.match(app.renderAST({ entities: {} }), /No AST to display/);
    assert.match(app.renderAST({ entities: [{name:'Item'}], relations: {length:1} }), /"Item"/);
});

test('AST previews show source lines only for known positions', () => {
    const html = browser().renderAST({
        entities: [{ name: 'Item', fields: [] }],
        relations: [{ sourceEntity: 'Item', name: 'LINKS', targetEntity: 'Item', relationType: 'ONE_TO_MANY', line: 4 }]
    });
    assert.doesNotMatch(html, /line undefined/);
    assert.match(html, /class="ast-line">\(line 4\)/);
    assert.equal((html.match(/class="ast-line"/g) || []).length, 1);
});

test('a partial enum field keeps its type when member metadata is unavailable', () => {
    const app = browser();
    assert.equal(app.displayDataType({ dataType: 'ENUM' }), 'ENUM');
    assert.equal(app.displayDataType({ dataType: 'ENUM', enumValues: ['Pending', null] }), 'ENUM("Pending")');
    assert.equal(app.displayDataType({}), 'Unknown type');
    const diagram = app.renderSchemaDiagram({ entities: [{ name: 'Item', fields: [{ name: 'state', dataType: 'ENUM' }] }] });
    assert.match(diagram, /class="schema-field-type">ENUM</);
    assert.equal(app.displayDataType({ dataType: 'ENUM', enumValues: ['Pending', 'Done'] }), 'ENUM("Pending", "Done")');
});

test('responses without phase metadata clear the running pipeline message', () => {
    const pipeline = { textContent: 'Compilation running' };
    const app = browser({
        document: {
            getElementById: id => id === 'pipeline-state' ? pipeline : null,
            querySelectorAll: () => [], addEventListener() {}
        }
    });
    app.applyPhaseStatuses(undefined, false, 'input');
    assert.equal(pipeline.textContent, 'Input failed');
    app.applyPhaseStatuses(undefined, true);
    assert.equal(pipeline.textContent, 'All phases completed');
});

test('entities with no field rows do not render a blank symbol table', () => {
    assert.match(browser().renderSymbolTable({Item:{fields:{}}}), /No symbols to display/);
});

test('symbol previews render only valid source lines', () => {
    const app = browser();
    for (const line of [undefined, -2, 1.5, '2']) {
        assert.match(app.renderSymbolTable({Item:{fields:{id:{line,dataType:'INT'}}}}), /class="symbol-line">—</);
    }
    assert.match(app.renderSymbolTable({Item:{fields:{id:{line:2,dataType:'INT'}}}}), /class="symbol-line">2</);
});

test('token previews omit invalid source coordinates and unknown token styles', () => {
    const html = browser().renderTokens([
        { type: 'IDENTIFIER', value: 'Task', line: 1, column: 8 },
        { type: 'constructor', value: 'Missing position', line: -1, column: 0 }
    ]);
    assert.match(html, /class="table-location">1:8</);
    assert.match(html, /class="table-location">—</);
    assert.match(html, /class="">constructor</);
    assert.match(browser().renderTokens({ length: 2 }), /No tokens to display/);
    assert.match(browser().renderTokens([{ type: '' }, { type: '  ' }]), /No tokens to display/);
    assert.match(browser().renderTokens([null, {}, { type: 'IDENTIFIER', value: 'Task' }]), />Task</);
});

test('the optimizer preview reports missing output without claiming that optimization succeeded', () => {
    const app = browser();
    assert.match(app.renderOptimizedIR({ optimizations: [{ pass: 'Example' }] }), /No Optimized IR to display/);
    assert.doesNotMatch(app.renderOptimizedIR({}), /already optimal|applied/);
    assert.match(app.renderOptimizedIR({ optimizedIR: { instructions: [] } }), /No optimizations required/);
    const incomplete = app.renderOptimizedIR({ optimizedIR: { instructions: [null, { op: ' ' }] } });
    assert.match(incomplete, /No Optimized IR to display/);
    assert.doesNotMatch(incomplete, /already optimal|applied/);
});

test('summary omits blank warnings while retaining usable warnings', () => {
    const content = {};
    const nodes = { 'dsl-editor': { value: '' }, 'compilation-summary': { classList: { add() {} } }, 'compilation-summary-content': content };
    const app = browser({
        document: { getElementById: id => nodes[id], querySelectorAll: () => [], addEventListener() {} },
        APIForgeSourceFrame: { sourceFrame }
    });
    app.renderSummary({ warnings: [null, {}, { phase: 7, message: 'A valid warning' }] });
    assert.match(content.innerHTML, /">1<\/span> warning/);
    assert.match(content.innerHTML, /A valid warning/);
    app.renderSummary({ warnings: 'invalid' });
    assert.doesNotMatch(content.innerHTML, /data-summary-metric="warnings"/);
});

test('blank warning messages do not create a warning metric or warning cards', () => {
    const summary = { classList: { add() {} } }, content = {};
    const app = browser({document: {
        getElementById: id => ({'compilation-summary':summary,'compilation-summary-content':content})[id],
        querySelectorAll: () => [], addEventListener() {}
    }});
    app.renderSummary({warnings:[{message:''},{message:'   '}]});
    assert.doesNotMatch(content.innerHTML, /summary-warning|warning-list/);
});

test('IR previews handle invalid instruction containers and preserve usable instructions', () => {
    const app = browser();
    assert.match(app.renderIR({ instructions: {} }, 'IR'), /No IR to display/);
    assert.match(app.renderIR({ instructions: [null, {}, {op:' '}] }, 'IR'), /No IR to display/);
    const html = app.renderIR({ instructions: [null, { op: 'CREATE_ENTITY', entity: 'Item' }] }, 'IR');
    assert.match(html, /CREATE_ENTITY.*Item/);
    assert.match(app.renderIR({ instructions: [{ op: 'EXTENSION<X>' }] }, 'IR'), />EXTENSION&lt;X&gt;</);
});

test('optimizer previews ignore unreadable pass records while retaining valid passes', () => {
    const html = browser().renderOptimizedIR({
        optimizedIR: { instructions: [] },
        optimizations: [null, { pass: ' ', description: 'Unattributed' }, { pass: 'Empty', description: '' }, { pass: 'Prune', description: 'Removed duplicates' }]
    });
    assert.match(html, /1 optimization applied/);
    assert.match(html, /Removed duplicates/);
    assert.doesNotMatch(html, /Unattributed|>Empty</);
});

test('the download ZIP rejects sizes that would overflow ZIP32 before calculating a checksum', () => {
    class SizedEncoder {
        encode(value) { return value === 'large' ? { length: 0xFFFFFFFF } : new TextEncoder().encode(value); }
    }
    const app = browser({ TextEncoder: SizedEncoder });
    assert.throws(() => app.createZip([{ path: 'entry.txt', content: 'large' }]), /ZIP64 file sizes and offsets/);
});

test('reused ZIP checksum data yields standard CRC32 in local and central headers', async () => {
    const app = browser();
    const zip = await app.createZip([{ path: 'empty', content: '' }, { path: 'known', content: '123456789' }]).arrayBuffer();
    const view = new DataView(zip);
    assert.equal(view.getUint32(14, true), 0);
    assert.equal(view.getUint32(35 + 14, true), 0xCBF43926);
    const central = view.getUint32(zip.byteLength - 6, true);
    assert.equal(view.getUint32(central + 51 + 16, true), 0xCBF43926);
});

test('SQL previews highlight generated identity and collation syntax', () => {
    const html = browser().highlightSQL('GENERATED BY DEFAULT AS IDENTITY (SEQUENCE NAME "IDENTITY") COLLATE "C"');
    for (const token of ['GENERATED', 'IDENTITY', 'SEQUENCE', 'COLLATE']) {
        assert.ok(html.includes('<span class="sql-keyword">' + token + '</span>'));
    }
    assert.ok(html.includes('&quot;IDENTITY&quot;'));
});

test('MySQL session and character set keywords retain their original SQL spelling', () => {
    const output = browser().highlightSQL("SET SESSION time_zone = '+00:00';\nCHAR(36) CHARACTER SET ascii");
    for (const keyword of ['SESSION', 'CHARACTER', 'SET']) {
        assert.ok(output.includes('<span class="sql-keyword">' + keyword + '</span>'));
    }
    assert.ok(output.includes("'+00:00'"));
});

test('PostgreSQL index syntax is styled without changing quoted identifiers', () => {
    const html = browser().highlightSQL('CREATE INDEX "index" ON "items" USING btree ("name");');
    for (const word of ['INDEX', 'USING', 'btree']) {
        assert.ok(html.includes('<span class="sql-keyword">' + word + '</span>'));
    }
    assert.ok(html.includes('&quot;index&quot;'));
});

test('edit distance removes common ends without dropping changes or boundary insertions', () => {
    const start = 'prefix'.repeat(10000);
    const end = 'suffix'.repeat(10000);
    assert.equal(levenshtein(start + 'xy' + end, start + 'q' + end), 2);
    assert.equal(levenshtein(start + end, start + '!' + end), 1);
    assert.equal(levenshtein(start + end, start + end), 0);
});

test('phase labels stay readable when an optional phase is not a string', () => {
    const app = browser();
    assert.equal(app.formatPhaseName(42), 'Compiler');
    assert.equal(app.formatPhaseName(''), 'Compiler');
    assert.equal(app.formatPhaseName('  '), 'Compiler');
    assert.equal(app.formatPhaseName(' ir '), 'IR');
    assert.equal(app.formatPhaseName('codegen'), 'CodeGen');
});

test('diagnostic excerpts strip CRLF only from the displayed lines and keep caret spacing', () => {
    const frames = sourceFrame('\uFEFFfirst\r\n\tsecond\r\nthird\r\n', {line:2,column:2,endLine:3,endColumn:3});
    assert.deepEqual(frames, [
        {line:2,text:'\tsecond',pointer:'\t^^^^^^'}, {line:3,text:'third',pointer:'^^'}
    ]);
});

test('SQL highlighting resumes after either line ending', () => {
    const html = browser().highlightSQL('-- comment\rSELECT 1;\r\n-- other\nSELECT 2;');
    assert.equal((html.match(/class="sql-keyword">SELECT</g) || []).length, 2);
    assert.match(html, /class="sql-comment">-- comment<\/span>/);
});

test('SQL styling is case insensitive and keeps the original spelling', () => {
    const html = browser().highlightSQL('create TABLE item (a Integer DEFAULT \'null\')');
    assert.match(html, /class="sql-keyword">create</);
    assert.match(html, /class="sql-type">Integer</);
    assert.ok(html.includes("'null'"));
});

test('ZIP export rejects duplicate normalized names and unnamed files', () => {
    const app = browser();
    assert.throws(() => app.createZip([{path:'a.txt',content:'one'}, {path:'/a.txt',content:'two'}]), /distinct nonempty names/);
    assert.throws(() => app.createZip([{path:'/',content:'one'}]), /distinct nonempty names/);
});

test('ZIP names that encode to identical Unicode bytes cannot coexist', () => {
    const app = browser();
    assert.throws(() => app.createZip([{path:'a\uD800.txt',content:''},{path:'a\uFFFD.txt',content:''}]), /distinct nonempty names/);
});

test('generated API previews keep usable files when given incomplete entries', () => {
    const app = browser();
    assert.match(app.renderAPIFiles({ length: 2 }), /No API files generated/);
    const html = app.renderAPIFiles([null, { path: 'missing.js' }, { path: 'app.js', content: '' }]);
    assert.match(html, /app\.js/);
    assert.doesNotMatch(html, /missing\.js/);
});

test('dedicated generated file previews handle absent or incomplete file lists', () => {
    const app = browser();
    assert.match(app.renderSQL(null), /No SQL generated/);
    for (const content of [null, '  \n', {}]) {
        assert.match(app.renderSQL([{ path: 'database/schema.sql', content }]), /No SQL generated/);
    }
    assert.match(app.renderSwagger([null]), /No Swagger spec generated/);
    assert.match(app.renderSwagger([{ path: 'swagger.json' }]), /No Swagger spec generated/);
    assert.match(app.renderSwagger([{ path: 'swagger.json', content: '  \n' }]), /No Swagger spec generated/);
    assert.match(app.renderSQL([null, { path: 'database/schema.sql', content: 'SELECT 1;' }]), /SELECT/);
});

test('IR field previews retain valid metadata alongside incomplete entries', () => {
    const html = browser().renderIR({ instructions: [{
        op: 'ADD_FIELD', entity: 'User', field: 'name', dataType: 'STRING',
        constraints: 'REQUIRED', validations: [null, {}, { type: 'MIN', value: 0 }]
    }] }, 'IR');
    assert.match(html, /ADD_FIELD.*name/);
    assert.match(html, /MIN 0/);
    assert.doesNotMatch(html, /REQUIRED|undefined/);
});

test('empty compiler phase states fall back to legacy execution flags', () => {
    const app = browser();
    const statuses = {};
    app.setPhaseStatus = (phase, status) => { statuses[phase] = status; };
    app.applyPhaseStatuses({ lexer: true, parser: false }, false, 'parser', {});
    assert.equal(statuses.lexer, 'success');
    assert.equal(statuses.parser, 'error');
    assert.equal(statuses.codegen, 'skipped');
});

test('SQL comments suppress keyword styling until their closing delimiter or end of input', () => {
    const html = browser().highlightSQL('/* closed */ SELECT 1; /* SELECT &\nCREATE');
    assert.equal((html.match(/class="sql-keyword">SELECT/g) || []).length, 1);
    assert.match(html, /<span class="sql-comment">\/\* SELECT &amp;\nCREATE<\/span>$/);
});

test('an incomplete AST keeps named entities, fields and relationships visible', () => {
    const app = browser();
    const html = app.renderAST({
        entities: [null, { name: 'Item', fields: [null, { name: 'value', dataType: 'STRING',
            constraints: 'REQUIRED', validations: [null, { type: 'MIN_LENGTH', value: 0 }, { type: 'MAX_LENGTH' }] }] }],
        relations: [null, { name: 'RELATED', sourceEntity: 'Item', targetEntity: 'Item' }]
    });
    assert.match(html, /"Item"/);
    assert.match(html, />value</);
    assert.match(html, />RELATED</);
    assert.match(html, /MIN_LENGTH 0/);
    assert.doesNotMatch(html, /REQUIRED|MAX_LENGTH|undefined/);
    assert.match(app.renderAST({ entities: [null] }), /No AST to display/);
});

test('symbol rows skip missing fields and keep the entity label on the first valid field', () => {
    const html = browser().renderSymbolTable({ Item: { fields: {
        unavailable: null,
        id: { dataType: 'INT', constraints: 'REQUIRED', validations: [null, { type: 'MIN', value: 0 }] }
    } } });
    assert.match(html, /class="symbol-entity">Item</);
    assert.match(html, /class="symbol-field">id</);
    assert.match(html, /class="symbol-validation">MIN 0</);
    assert.doesNotMatch(html, /unavailable|REQUIRED/);
});

test('phase shortcuts scroll to errors without animation when reduced motion is enabled', () => {
    for (const [reducedMotion, behavior] of [[true, 'instant'], [false, 'smooth']]) {
        let click, scroll;
        const errorPanel = { classList: { contains: () => true }, scrollIntoView: options => { scroll = options; } };
        const app = browser({
            document: {
                getElementById: id => id === 'error-panel' ? errorPanel : null,
                querySelectorAll: selector => selector === '.status-item'
                    ? [{ addEventListener: (_, handler) => { click = handler; }, getAttribute: () => 'parser' }]
                    : [],
                addEventListener() {}
            },
            window: { matchMedia: () => ({ matches: reducedMotion }) }
        });
        app.setupPhaseClickHandlers();
        click();
        assert.equal(scroll.behavior, behavior);
        assert.equal(scroll.block, 'nearest');
    }
});

test('schema diagram relationship lookup keeps the first card when names repeat', () => {
    const app = browser();
    const relation = { name: 'link', sourceEntity: 'Repeated', targetEntity: 'Target', relationType: 'ONE_TO_MANY' };
    const base = app.renderSchemaDiagram({ entities: [{ name: 'Repeated' }, { name: 'Target' }], relations: [relation] });
    const duplicate = app.renderSchemaDiagram({ entities: [{ name: 'Repeated' }, { name: 'Target' }, { name: 'Repeated' }], relations: [relation] });
    const path = html => html.match(/class="schema-connector"[^>]* d="([^"]+)"/)?.[1];
    assert.ok(path(base));
    assert.equal(path(duplicate), path(base));
});

test('generated file preview markup preserves source carriage returns for copy', () => {
    const html = browser().renderAPIFiles([{ path: 'example.js', content: 'one\r\ntwo\rthree & #13;' }]);
    assert.match(html, /data-copy-source>\none&#13;\ntwo&#13;three &amp; #13;/);
});

test('explicit legacy failure phases are matched after trimming whitespace', () => {
    const app = browser();
    const statuses = {};
    app.setPhaseStatus = (phase, status) => { statuses[phase] = status; };
    app.applyPhaseStatuses({}, false, '  parser  ');
    assert.equal(statuses.lexer, 'success');
    assert.equal(statuses.parser, 'error');
    assert.equal(statuses.semantic, 'skipped');
});

test('compile summary counts named AST records without counting missing entries', () => {
    const content = {};
    const nodes = { 'compilation-summary': { classList: { add() {} } }, 'compilation-summary-content': content };
    const app = browser({ document: { getElementById: id => nodes[id], querySelectorAll: () => [], addEventListener() {} } });
    app.renderSummary({ ast: { entities: [null, { name: 'Item', fields: [null, { name: 'id' }] }], relations: [null, { name: 'links' }] } });
    for (const [metric, label] of [['entities', 'entity'], ['fields', 'field'], ['relationships', 'relationship']]) {
        assert.match(content.innerHTML, new RegExp(`data-summary-metric="${metric}"><span class="summary-value">1</span> <span class="summary-label">${label}</span>`));
    }
});

test('Tab indentation restores both scroll offsets if rewriting the editor moves them', () => {
    let text = 'ENTITY Item';
    const editor = {
        get value() { return text; },
        set value(next) { text = next; this.scrollTop = this.scrollLeft = 0; },
        selectionStart: 7, selectionEnd: 7, scrollTop: 240, scrollLeft: 70,
        dispatchEvent() {}
    };
    const app = browser({
        document: { getElementById: id => id === 'dsl-editor' ? editor : null, querySelectorAll: () => [], addEventListener() {} },
        Event
    });
    app.indentEditor({ key: 'Tab', preventDefault() {} });
    assert.equal(editor.value, 'ENTITY     Item');
    assert.equal(editor.scrollTop, 240);
    assert.equal(editor.scrollLeft, 70);
});

test('SQL previews preserve carriage returns without interrupting highlighting', () => {
    const html = browser().renderSQL([{ path: 'database/schema.sql', content: '-- note\r\nSELECT 1;\rSELECT 2;' }]);
    assert.match(html, /-- note<\/span>&#13;\n<span class="sql-keyword">SELECT<\/span> 1;&#13;/);
    assert.equal((html.match(/class="sql-keyword">SELECT/g) || []).length, 2);
});

test('compiler previews omit missing default values and retain zero and false', () => {
    const app = browser();
    const fields = [
        { name: 'missing', dataType: 'INT', defaultValue: {} },
        { name: 'zero', dataType: 'INT', defaultValue: { value: 0 } },
        { name: 'flag', dataType: 'BOOLEAN', defaultValue: { value: false } }
    ];
    const html = [
        app.renderAST({ entities: [{ name: 'Item', fields }] }),
        app.renderSymbolTable({ Item: { fields: Object.fromEntries(fields.map(field => [field.name, field])) } }),
        app.renderIR({ instructions: fields.map(field => ({ ...field, op: 'ADD_FIELD', entity: 'Item', field: field.name })) })
    ];
    for (const preview of html) {
        assert.doesNotMatch(preview, /undefined/);
        assert.match(preview, />[^<]*\b0\b[^<]*</);
        assert.match(preview, />[^<]*\bfalse\b[^<]*</);
    }
});

test('optimizer summary counts only displayed instructions on both sides', () => {
    const instruction = { op: 'CREATE_ENTITY', entity: 'Item' };
    const html = browser().renderOptimizedIR({
        ir: { instructions: [instruction, {}, instruction] },
        optimizedIR: { instructions: [null, instruction] },
        optimizations: [{ pass: 'Deduplicate', description: 'Removed duplicate declaration' }]
    });
    assert.match(html, /instructions: 2 → 1/);
});

test('SQL preview styles boolean defaults without altering quoted copies', () => {
    const html = browser().highlightSQL("DEFAULT true, DEFAULT FALSE, DEFAULT 'TRUE'");
    assert.match(html, /class="sql-keyword">true<\/span>/);
    assert.match(html, /class="sql-keyword">FALSE<\/span>/);
    assert.ok(html.endsWith("'TRUE'"));
});

test('project download safely ignores missing and unusable file lists', () => {
    const app = browser();
    app.downloadBlob = () => assert.fail('No generated project available');
    for (const expression of ['null', '{}', '{ generatedFiles: { length: 1 } }', '{ generatedFiles: [] }']) {
        vm.runInContext('lastCompileResult = ' + expression, app);
        app.downloadProject();
    }
});

test('SQL highlights constraint predicates without restyling identifiers or literals', () => {
    const html = browser().highlightSQL("CHECK (status IN ('IN') OR note IS NULL)");
    for (const predicate of ['IN', 'OR', 'IS']) assert.ok(html.includes(`class="sql-keyword">${predicate}<`));
    assert.ok(html.includes("'IN'"));
    assert.doesNotMatch(html, /class="sql-keyword">status/);
});

test('Live API explains why a successful compile with zero endpoints cannot start', () => {
    const app = browser();
    app.captureLiveCompilation({ generatedFiles: [{ path: 'swagger.json', content: '{"paths":{}}' }] }, '', 'mysql');
    assert.equal(vm.runInContext('liveMessage', app), 'The generated OpenAPI contains no endpoints to run.');
    assert.equal(vm.runInContext('liveOperations.length', app), 0);
});

test('the SQL preview highlights MySQL table options without restyling their values', () => {
    const html = browser().highlightSQL('ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
    assert.match(html, /class="sql-keyword">ENGINE<\/span>=InnoDB/);
    assert.match(html, /class="sql-keyword">CHARSET<\/span>=utf8mb4/);
});

test('validation previews ignore unreadable metadata without losing scalar values', () => {
    const app = browser();
    const text = app.formatPreviewValidations([{ type: 'BAD', value: { toString: null } }, { type: 'MIN', value: 0 }]);
    assert.equal(text, 'MIN 0');
});
