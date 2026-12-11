import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseYamlList,
    parseYamlObject,
    formatScalar,
    formatYamlString,
    mergeYamlHeaders,
    serializeYamlHeaders,
} from '../yaml.js';
import {
    ensureStore,
    getRewriteModelCandidates,
    setRewriteModelCandidates,
    removeConnectionById,
} from '../storage.js';
import {
    applyActiveConnection,
    createRewriteRouter,
    shouldRecordRequest,
    buildRequestMetadata,
    buildFetchModelsBackendBody,
    buildTestMessageBody,
} from '../transport.js';

const SOURCES = { CUSTOM: 'custom', CLAUDE: 'claude' };

test('formatScalar and formatYamlString safely escape backslashes, quotes, newlines and YAML special characters', () => {
    assert.equal(formatScalar('plain-token'), 'plain-token');
    assert.equal(formatScalar('a\\b"c\nd\re\tf'), '"a\\\\b\\"c\\nd\\re\\tf"');
    assert.equal(formatScalar('sk-123 #comment: value'), '"sk-123 #comment: value"');
    assert.equal(formatScalar('12345'), '"12345"');
    assert.equal(formatScalar('true'), '"true"');
    assert.equal(formatScalar(''), '""');
    assert.equal(formatYamlString('sk-"a\\b"\nc'), '"sk-\\"a\\\\b\\"\\nc"');
});

test('parseYamlObject preserves quoted string types and unescapes escapes without mis-coercing numbers/booleans', () => {
    const parsed = parseYamlObject([
        'top_k: 20',
        'repetition_penalty: 1.1',
        'stream_flag: true',
        'empty_val: null',
        'quoted_num: "00123"',
        'quoted_bool: "true"',
        'quoted_null: \'null\'',
        'escaped: "line1\\nline2 \\"q\\" \\\\end"',
        'single_quoted: \'it\'\'s fine\'',
        'inline_comment: 42 # trailing comment',
    ].join('\n'));
    assert.strictEqual(parsed.top_k, 20);
    assert.strictEqual(parsed.repetition_penalty, 1.1);
    assert.strictEqual(parsed.stream_flag, true);
    assert.strictEqual(parsed.empty_val, null);
    assert.strictEqual(parsed.quoted_num, '00123');
    assert.strictEqual(parsed.quoted_bool, 'true');
    assert.strictEqual(parsed.quoted_null, 'null');
    assert.strictEqual(parsed.escaped, 'line1\nline2 "q" \\end');
    assert.strictEqual(parsed.single_quoted, "it's fine");
    assert.strictEqual(parsed.inline_comment, 42);
});

test('parseYamlList unquotes and unescapes list entries cleanly', () => {
    const items = parseYamlList('- top_p\n- "frequency_penalty"\n- \'presence_penalty\'\n# comment\n- ');
    assert.deepEqual(items, ['top_p', 'frequency_penalty', 'presence_penalty']);
});

test('mergeYamlHeaders deduplicates case-insensitively and blocks custom headers from overriding protected auth headers', () => {
    const base = serializeYamlHeaders({ Authorization: 'Bearer sk-real-"key"\\1' });
    const merged = mergeYamlHeaders(
        base,
        parseYamlObject('authorization: Bearer evil\nX-Custom: "001"\nx-custom: "002"\nX-Test: val', { coerce: false }),
        { protectedKeys: ['authorization'] },
    );
    const parsed = parseYamlObject(merged, { coerce: false });
    // Authorization stays intact, never duplicated or overridden in different casing.
    const authKeys = Object.keys(parsed).filter(k => k.toLowerCase() === 'authorization');
    assert.deepEqual(authKeys, ['Authorization']);
    assert.equal(parsed.Authorization, 'Bearer sk-real-"key"\\1');
    // Custom header deduplicated case-insensitively with latest value kept as string.
    const customKeys = Object.keys(parsed).filter(k => k.toLowerCase() === 'x-custom');
    assert.equal(customKeys.length, 1);
    assert.equal(parsed[customKeys[0]], '002');
    assert.equal(parsed['X-Test'], 'val');
});

test('P1-4: normal request clears all 8 native oai_settings residual fields and never leaks native ST headers', () => {
    const store = {
        enabled: true,
        viewMode: 'cxh',
        selectedConnectionId: 'oai',
        connections: [
            {
                id: 'oai',
                name: '主 OpenAI',
                format: 'openai',
                endpoint: 'https://oai.invalid',
                apiKey: 'sk-oai-key',
                model: 'gpt-4o',
                includeBody: '',
                excludeBody: '',
                includeHeaders: 'X-App: connexhub',
                excludeChecks: ['top_p'],
                promptPostProcessing: '',
            },
            {
                id: 'cl',
                name: '主 Claude',
                format: 'claude',
                endpoint: 'https://claude.invalid',
                apiKey: 'sk-claude-key',
                model: 'claude-3-7',
                includeBody: 'top_k: 40\nunsupported_field: 99',
                excludeBody: '',
                includeHeaders: 'X-Ignored: true',
                excludeChecks: ['temperature'],
                promptPostProcessing: 'merge',
            },
        ],
    };
    const router = createRewriteRouter({ oaiSettings: {}, sources: SOURCES });

    // OpenAI normal request starting from a generateData polluted with stale native ST fields:
    const oaiData = {
        chat_completion_source: 'custom',
        custom_url: 'https://native-st.invalid/v1',
        reverse_proxy: 'https://stale-proxy.invalid',
        proxy_password: 'stale-proxy-password',
        secret_id: 'stale-secret-id',
        custom_include_headers: 'Authorization: Bearer NATIVE_ST_LEAK\nX-Native-Leak: secret',
        custom_include_body: 'native_param: 123',
        custom_exclude_body: '- max_tokens',
        custom_prompt_post_processing: 'strict',
        top_p: 0.9,
        model: 'native-model',
    };
    assert.equal(applyActiveConnection(oaiData, { store, router, sources: SOURCES }), true);
    assert.equal(oaiData.custom_url, 'https://oai.invalid/v1');
    assert.equal(oaiData.model, 'gpt-4o');
    assert.equal(Object.hasOwn(oaiData, 'reverse_proxy'), false);
    assert.equal(Object.hasOwn(oaiData, 'proxy_password'), false);
    assert.equal(Object.hasOwn(oaiData, 'secret_id'), false);
    assert.equal(Object.hasOwn(oaiData, 'custom_include_body'), false);
    assert.equal(oaiData.custom_exclude_body.includes('max_tokens'), false);
    assert.equal(oaiData.custom_exclude_body.includes('- top_p'), true);
    assert.equal(Object.hasOwn(oaiData, 'custom_prompt_post_processing'), false);
    assert.equal(Object.hasOwn(oaiData, 'top_p'), false);
    assert.equal(oaiData.custom_include_headers.includes('NATIVE_ST_LEAK'), false);
    assert.equal(oaiData.custom_include_headers.includes('X-Native-Leak'), false);
    const parsedHeaders = parseYamlObject(oaiData.custom_include_headers, { coerce: false });
    assert.equal(parsedHeaders.Authorization, 'Bearer sk-oai-key');
    assert.equal(parsedHeaders['X-App'], 'connexhub');

    // Claude normal request clears all OpenAI residuals and applies allowlisted extra body only:
    store.selectedConnectionId = 'cl';
    const claudeData = {
        chat_completion_source: 'claude',
        custom_url: 'https://stale-oai.invalid/v1',
        custom_include_headers: 'Authorization: Bearer STALE',
        custom_include_body: 'stale: 1',
        custom_exclude_body: '- stop',
        secret_id: 'stale-secret',
        temperature: 0.8,
        model: 'old',
    };
    assert.equal(applyActiveConnection(claudeData, { store, router, sources: SOURCES }), true);
    assert.equal(claudeData.reverse_proxy, 'https://claude.invalid');
    assert.equal(claudeData.proxy_password, 'sk-claude-key');
    assert.equal(claudeData.model, 'claude-3-7');
    assert.equal(claudeData.top_k, 40);
    assert.equal(Object.hasOwn(claudeData, 'unsupported_field'), false);
    assert.equal(Object.hasOwn(claudeData, 'temperature'), false);
    assert.equal(claudeData.custom_prompt_post_processing, 'merge');
    assert.equal(Object.hasOwn(claudeData, 'custom_url'), false);
    assert.equal(Object.hasOwn(claudeData, 'custom_include_headers'), false);
    assert.equal(Object.hasOwn(claudeData, 'secret_id'), false);
});

test('P1-4: fetchModels backend body and sendTestMessage body safely escape special API keys and apply connection params', () => {
    const trickyKey = 'sk-test-"quote"\\slash #hash: colon\nnewline';
    const conn = {
        id: 'c1',
        name: '特殊Key连接',
        format: 'openai',
        endpoint: 'https://api.invalid',
        apiKey: trickyKey,
        model: 'gpt-test',
        includeHeaders: 'Authorization: Bearer override-attempt\nX-Org: org-123',
        includeBody: 'top_k: 16',
        excludeBody: '- top_p',
        excludeChecks: ['temperature'],
        promptPostProcessing: 'semi',
    };

    const statusBody = buildFetchModelsBackendBody(conn, 'https://api.invalid/v1', SOURCES);
    const statusHeaders = parseYamlObject(statusBody.custom_include_headers, { coerce: false });
    assert.equal(statusHeaders.Authorization, `Bearer ${trickyKey}`);
    assert.equal(statusHeaders['X-Org'], 'org-123');

    const testBody = buildTestMessageBody(conn, SOURCES);
    assert.equal(testBody.custom_url, 'https://api.invalid/v1');
    assert.equal(testBody.custom_include_body, 'top_k: 16');
    assert.equal(testBody.custom_prompt_post_processing, 'semi');
    assert.match(testBody.custom_exclude_body, /top_p/);
    assert.match(testBody.custom_exclude_body, /temperature/);
    const testHeaders = parseYamlObject(testBody.custom_include_headers, { coerce: false });
    assert.equal(testHeaders.Authorization, `Bearer ${trickyKey}`);
    assert.equal(testHeaders['X-Org'], 'org-123');
});

test('P2-10: shouldRecordRequest handles null conn safely and buildRequestMetadata carries main connection name', () => {
    const store = { enabled: true, viewMode: 'cxh', selectedConnectionId: null, connections: [] };
    const router = createRewriteRouter({ oaiSettings: {}, sources: SOURCES });
    assert.equal(shouldRecordRequest({ chat_completion_source: 'custom' }, { store, mainApi: 'openai', router, sources: SOURCES }), false);

    store.connections.push({ id: 'c1', name: '生产渠道', format: 'openai', endpoint: 'https://prod.invalid/v1' });
    store.selectedConnectionId = 'c1';
    assert.deepEqual(buildRequestMetadata({}, { store, router }), { phase: 'initial', connectionName: '生产渠道' });
});

test('P2-10: rewrite modelCache stays isolated from main connection availableModels and cleans up on delete', () => {
    const ext = {};
    const store = ensureStore(ext);
    const conn = { id: 'c1', name: 'A', availableModels: [{ id: 'main-m1' }] };
    store.connections.push(conn);
    store.selectedConnectionId = 'c1';
    store.rewrite.connectionId = 'c1';

    setRewriteModelCandidates(store, 'c1', [{ id: 'rw-m1' }, { id: 'rw-m2' }]);
    // Main connection availableModels is untouched; rewrite.availableModels does not duplicate.
    assert.deepEqual(conn.availableModels, [{ id: 'main-m1' }]);
    assert.deepEqual(store.rewrite.availableModels, []);
    assert.deepEqual(getRewriteModelCandidates(store, 'c1'), [{ id: 'rw-m1' }, { id: 'rw-m2' }]);

    // Deleting connection cleans modelCache and resets deleted rewrite.connectionId.
    assert.equal(removeConnectionById(store, 'c1'), true);
    assert.equal(Object.hasOwn(store.rewrite.modelCache, 'c1'), false);
    assert.equal(store.rewrite.connectionId, '');
    assert.equal(store.selectedConnectionId, null);
});

test('EGM audit regressions: quoted inline YAML comments & keyless OpenAI fetchModels', () => {
    const obj = parseYamlObject('X-Foo: "bar" # trailing note\nX-Hash: "a#b" # ok\nX-Single: \'val\'\'s\' # note', { coerce: false });
    assert.equal(obj['X-Foo'], 'bar');
    assert.equal(obj['X-Hash'], 'a#b');
    assert.equal(obj['X-Single'], "val's");

    const keylessOai = { format: 'openai', endpoint: 'http://127.0.0.1:11434/v1', apiKey: '', includeHeaders: '' };
    const backendBody = buildFetchModelsBackendBody(keylessOai, 'http://127.0.0.1:11434/v1', SOURCES);
    assert.equal(backendBody.custom_url, 'http://127.0.0.1:11434/v1');
    assert.equal(backendBody.custom_include_headers, '');

    const keylessClaude = { format: 'claude', endpoint: 'https://claude.invalid', apiKey: '', includeHeaders: '' };
    assert.throws(() => buildFetchModelsBackendBody(keylessClaude, 'https://claude.invalid', SOURCES), /API Key/);
});
