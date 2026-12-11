const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const textProcessor = require('../js/core/text-processor.js');

const file = (name = 'alpha.txt') => ({ name, type: 'text/plain', size: 12 });

function setup() {
    const readers = [];
    const timers = new Map();
    const statuses = [];
    const panels = Array.from({ length: 4 }, () => ({ noData: true }));
    const button = { disabled: false };
    let loading = false;
    let timerId = 0;
    let stops = 0;
    let activeMode = 'stats';
    const nodes = { analyzeButton: button, fileInfo: {}, statsView: panels[0] };
    class Reader {
        constructor() { this.readyState = 0; readers.push(this); }
        readAsText(selected) { this.selected = selected; this.readyState = 1; }
        abort() { this.readyState = 2; this.aborted = true; this.onabort?.(); }
        load(text) { this.readyState = 2; this.onload({ target: { result: text } }); }
    }
    class Analysis {
        constructor(words) { this.wordList = words; this.draws = 0; }
        updateData(words) { this.wordList = words; }
        cleanup() { this.cleaned = true; }
        draw() { this.draws++; }
    }
    const WordCloud = () => {};
    WordCloud.stop = () => { stops++; };
    const context = {
        window: { addEventListener() {} },
        document: { addEventListener() {}, body: { style: {} },
            getElementById: id => nodes[id] || panels[0],
            querySelector: () => ({ dataset: { tab: activeMode } }),
            querySelectorAll: selector => selector === '.viewPanel' ? panels : [] },
        FileReader: Reader, WordCloud, PassCloudText: textProcessor,
        WordCloudAnalysis: Analysis, PartialAnalysis: Analysis, StatsAnalysis: Analysis, HeatmapAnalysis: Analysis,
        I18n: { t: (key, values) => `${key}:${values?.name || ''}` },
        PassCloudUtils: {
            notify: key => statuses.push(key), visibleText: value => value,
            showLoading: key => { loading = true; statuses.push(key); },
            hideLoading: () => { loading = false; },
            showNoData: (panel, value) => { panel.noData = value; },
        },
        setTimeout: callback => { timers.set(++timerId, callback); return timerId; },
        clearTimeout: id => timers.delete(id),
    };
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/main.js'), 'utf8') +
        '\nglobalThis.App = PassCloudApp;', context);
    context.App.prototype.init = () => {};
    const app = new context.App();
    return { app, readers, timers, statuses, panels, button,
        get loading() { return loading; }, get stops() { return stops; },
        mode: value => { activeMode = value; },
        flush() { for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } },
    };
}

test('an older reader cannot publish results for a newly selected file', () => {
    const s = setup();
    s.app.selectFile(file());
    s.app.analyze();
    s.app.selectFile(file('bravo.txt'));
    assert.equal(s.readers[0].aborted, true);
    s.readers[0].load('alpha\nalpha');
    s.flush();
    assert.equal(s.app.currentFileName, 'bravo.txt');
    assert.equal(s.app.wordList.length, 0);
    assert.equal(s.statuses.at(-1), 'status.fileSelected');
    assert.equal(s.button.disabled, false);
    assert.equal(s.loading, false);
});

for (const callback of ['onerror', 'onabort']) {
    test(`old ${callback} cannot finish or overwrite the next analysis`, () => {
        const s = setup();
        s.app.selectFile(file()); s.app.analyze();
        s.app.selectFile(file('bravo.txt')); s.app.analyze();
        s.readers[0][callback]();
        assert.equal(s.button.disabled, true);
        assert.equal(s.loading, true);
        assert.equal(s.statuses.at(-1), 'loading.reading');
        s.readers[1].load('bravo'); s.flush();
        assert.deepEqual(JSON.parse(JSON.stringify(s.app.wordList)), [['bravo', 1]]);
        assert.equal(s.statuses.at(-1), 'status.done');
    });
}

test('selecting a file cancels the deferred draw and its completion notification', () => {
    const s = setup();
    s.app.selectFile(file()); s.app.analyze(); s.readers[0].load('alpha\nalpha');
    const late = [...s.timers.values()][0];
    s.app.selectFile(file('bravo.txt'));
    late(); s.flush();
    assert.equal(s.app.wordList.length, 0);
    assert.equal(s.app.statsAnalysis.draws, 0);
    assert.equal(s.statuses.at(-1), 'status.fileSelected');
    assert.ok(s.panels.every(panel => panel.noData));
});

test('an invalid selection also clears prior results and cancels pending reads', () => {
    const s = setup();
    s.app.selectFile(file()); s.app.analyze(); s.readers[0].load('alpha'); s.flush();
    s.app.analyze();
    s.app.selectFile({ ...file('invalid.bin'), type: 'application/octet-stream' });
    s.readers[1].load('old'); s.flush();
    assert.equal(s.app.currentFile, null);
    assert.equal(s.app.currentFileName, '');
    assert.equal(s.app.wordList.length, 0);
    assert.equal(s.statuses.at(-1), 'status.invalidType');
    assert.ok(s.panels.every(panel => panel.noData));
});

test('cleanup invalidates pending callbacks without another notification', () => {
    const s = setup();
    s.app.selectFile(file()); s.app.analyze();
    s.app.cleanup();
    const count = s.statuses.length;
    s.readers[0].load('alpha'); s.readers[0].onerror(); s.flush();
    assert.equal(s.statuses.length, count);
    assert.equal(s.app.wordList.length, 0);
    assert.equal(s.loading, false);
});

test('current read failure releases the button and permits retry', () => {
    const s = setup();
    s.app.selectFile(file()); s.app.analyze(); s.readers[0].onerror();
    assert.equal(s.statuses.at(-1), 'status.readFailed');
    assert.equal(s.button.disabled, false);
    s.app.analyze(); s.readers[1].load('alpha'); s.flush();
    assert.equal(s.statuses.at(-1), 'status.done');
});

test('current processing and drawing failures leave no result associated with the file', () => {
    for (const method of ['processText', 'drawCurrentMode']) {
        const s = setup();
        s.app[method] = () => { throw new Error('synthetic failure'); };
        s.app.selectFile(file()); s.app.analyze(); s.readers[0].load('alpha'); s.flush();
        assert.equal(s.statuses.at(-1), 'status.processFailed');
        assert.equal(s.app.wordList.length, 0);
        assert.equal(s.button.disabled, false);
        assert.equal(s.loading, false);
    }
});

test('a tab change during the draw delay uses the current tab', () => {
    const s = setup();
    s.app.selectFile(file()); s.app.analyze(); s.readers[0].load('alpha');
    s.mode('heatmap'); s.flush();
    assert.equal(s.app.statsAnalysis.draws, 0);
    assert.equal(s.app.heatmapAnalysis.draws, 1);
});

test('analyze during an active read does not replace its loading state or add a reader', () => {
    const s = setup();
    s.app.selectFile(file()); s.app.analyze();
    const count = s.statuses.length;
    s.app.analyze();
    assert.equal(s.statuses.length, count);
    assert.equal(s.readers.length, 1);
});
