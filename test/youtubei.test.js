import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchComments } from '../extension/background/youtubei.js'

globalThis.chrome = {
    runtime: { getURL: path => 'chrome-extension://test/' + path },
    declarativeNetRequest: { updateSessionRules: async () => {} }
}

function continuation(token) {
    return { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } }
}

function videoWithComments(...items) {
    const contents = [{ itemSectionRenderer: { sectionIdentifier: 'comment-item-section', contents: items } }]
    return { contents: { twoColumnWatchNextResults: { results: { results: { contents } } } } }
}

test('posts the video ID then each continuation to next and reads both comment formats', async t => {
    const commentRenderer = { commentId: 'a', contentText: { runs: [{ text: '1:23' }] } }
    const firstPage = [{ commentThreadRenderer: { comment: { commentRenderer } } }, continuation('second')]
    const commentViewModel = { commentViewModel: { commentKey: 'key' } }
    const secondPage = [{ commentThreadRenderer: { commentViewModel } }, continuation('second')]
    const mutations = [
        {},
        { properties: { commentId: 'b', content: { content: '2:34' } }, author: { displayName: 'Sam' } },
        { properties: { content: { content: '3:45' } } }
    ].map(commentEntityPayload => ({ entityKey: 'key', payload: { commentEntityPayload } }))
    const responses = [
        videoWithComments({}, continuation('first')),
        { onResponseReceivedEndpoints: [{ reloadContinuationItemsCommand: { continuationItems: firstPage } }] },
        {
            onResponseReceivedEndpoints: [{}, { appendContinuationItemsAction: { continuationItems: secondPage } }],
            frameworkUpdates: { entityBatchUpdate: { mutations } }
        }
    ]
    const requests = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url.split('?')[0], 'https://www.youtube.com/youtubei/v1/next')
        assert.equal(options.method, 'POST')
        assert.equal(options.credentials, 'omit')
        assert.equal(options.redirect, 'manual')
        assert.equal(options.headers['Content-Type'], 'application/json')
        const { context, ...params } = JSON.parse(options.body)
        assert.equal(context.client.clientName, 'WEB')
        assert.ok(context.client.clientVersion)
        requests.push(params)
        return Response.json(responses.shift())
    })

    const comments = await fetchComments('video')
    assert.deepEqual(comments.map(c => [c.commentId, c.text]), [['a', '1:23'], ['b', '2:34']])
    assert.equal(comments[1].authorName, 'Sam')
    assert.deepEqual(requests, [{ videoId: 'video' }, { continuation: 'first' }, { continuation: 'second' }])
})

test('disabled comments require only the video request', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(videoWithComments({ messageRenderer: {} })))
    assert.deepEqual(await fetchComments('video'), [])
    assert.equal(fetch.mock.callCount(), 1)
})

test('stops on a redirect without parsing the challenge page', async t => {
    t.mock.method(globalThis, 'fetch', async () => ({ type: 'opaqueredirect', ok: false, json: assert.fail }))
    assert.deepEqual(await fetchComments('video'), [])
})

test('reports HTTP errors before parsing the response body', async t => {
    t.mock.method(globalThis, 'fetch', async () => new Response('Unavailable', { status: 503 }))
    await assert.rejects(fetchComments('video'), /status 503/)
})

test('concurrent requests wait for one rule scoped to the extension host and next POSTs', async t => {
    const youtubei = await import('../extension/background/youtubei.js?concurrent')
    t.mock.method(chrome.runtime, 'getURL', path => 'moz-extension://install-uuid/' + path)
    let ready
    const update = t.mock.method(chrome.declarativeNetRequest, 'updateSessionRules', () =>
        new Promise(resolve => { ready = resolve }))
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}))
    const requests = [youtubei.fetchComments('one'), youtubei.fetchComments('two')]
    assert.equal(update.mock.callCount(), 1)
    assert.equal(fetch.mock.callCount(), 0)
    const { addRules, removeRuleIds } = update.mock.calls[0].arguments[0]
    assert.equal(addRules.length, 1)
    assert.deepEqual(removeRuleIds, [addRules[0].id])
    assert.deepEqual(addRules[0].condition, {
        initiatorDomains: ['install-uuid'],
        urlFilter: '|https://www.youtube.com/youtubei/v1/next?',
        resourceTypes: ['xmlhttprequest'],
        requestMethods: ['post']
    })
    assert.deepEqual(addRules[0].action, {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'origin', operation: 'remove' }]
    })
    ready()
    await Promise.all(requests)
    assert.equal(fetch.mock.callCount(), 2)
})

test('failed rule setup blocks the request and allows a later retry', async t => {
    const youtubei = await import('../extension/background/youtubei.js?retry')
    const update = t.mock.method(chrome.declarativeNetRequest, 'updateSessionRules')
    update.mock.mockImplementationOnce(async () => { throw new Error('Registration failed') })
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}))
    await assert.rejects(youtubei.fetchComments('video'), /Registration failed/)
    assert.equal(fetch.mock.callCount(), 0)
    await youtubei.fetchComments('video')
    assert.equal(update.mock.callCount(), 2)
    assert.equal(fetch.mock.callCount(), 1)
})
