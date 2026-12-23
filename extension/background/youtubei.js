const MAX_COMMENT_PAGES = 5
const MAX_COMMENTS = 100

const NEXT_URL = 'https://www.youtube.com/youtubei/v1/next'
const INNERTUBE_API_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8"
const INNERTUBE_CLIENT_NAME = "WEB"
const INNERTUBE_CLIENT_VERSION = "2.20211129.09.00"
let originRuleReady

// YouTube rejects the extension's Origin. Leave the page's own requests alone.
function configureOriginRule() {
    // Firefox uses a per-install UUID for the extension host, distinct from runtime.id.
    const extensionHost = new URL(chrome.runtime.getURL('')).hostname
    return chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [1],
        addRules: [{
            id: 1,
            action: {
                type: 'modifyHeaders',
                requestHeaders: [{ header: 'origin', operation: 'remove' }]
            },
            condition: {
                initiatorDomains: [extensionHost],
                urlFilter: `|${NEXT_URL}?`,
                resourceTypes: ['xmlhttprequest'],
                requestMethods: ['post']
            }
        }]
    })
}

export async function fetchComments(videoId) {
    const videoResponse = await fetchNext({ videoId })
    let token = commentsContinuationToken(videoResponse)
    if (!token) {
        return []
    }
    const comments = []
    let prevToken
    let pageCount = 0
    while (prevToken !== token && pageCount < MAX_COMMENT_PAGES && comments.length < MAX_COMMENTS) {
        const commentsResponse = await fetchNext({ continuation: token })
        prevToken = token
        const command = pageCount === 0 ? 'reloadContinuationItemsCommand' : 'appendContinuationItemsAction'
        const items = arrayOrEmpty(commentsResponse?.onResponseReceivedEndpoints)
            .flatMap(endpoint => arrayOrEmpty(endpoint?.[command]?.continuationItems))
        const mutations = arrayOrEmpty(commentsResponse?.frameworkUpdates?.entityBatchUpdate?.mutations)

        for (const item of items) {
            if (item?.commentThreadRenderer) {
                const commentThreadRenderer = item.commentThreadRenderer
                if (commentThreadRenderer.comment?.commentRenderer) {
                    const cr = commentThreadRenderer.comment.commentRenderer
                    const commentId = cr.commentId
                    const authorName = cr.authorText?.simpleText
                    const authorAvatar = cr.authorThumbnail?.thumbnails?.[0]?.url
                    const text = arrayOrEmpty(cr.contentText?.runs)
                        .map(run => run?.text)
                        .join("")
                    comments.push({
                        commentId,
                        authorName,
                        authorAvatar,
                        text
                    })
                } else if (commentThreadRenderer.commentViewModel) {
                    const commentKey = commentThreadRenderer.commentViewModel.commentViewModel?.commentKey
                    const mutation = mutations.find(m => commentKey && m?.entityKey === commentKey &&
                        typeof m.payload?.commentEntityPayload?.properties?.content?.content === 'string')
                    const commentEntityPayload = mutation?.payload?.commentEntityPayload
                    if (!commentEntityPayload) {
                        continue
                    }
                    const commentId = commentEntityPayload.properties.commentId
                    const authorName = commentEntityPayload.author?.displayName
                    const authorAvatar = commentEntityPayload.author?.avatarThumbnailUrl
                    const text = commentEntityPayload.properties.content.content
                    comments.push({
                        commentId,
                        authorName,
                        authorAvatar,
                        text
                    })
                }
            } else if (item?.continuationItemRenderer) {
                token = continuationToken(item) ?? token
            }
        }
        pageCount++
    }
    return comments
}

function arrayOrEmpty(value) {
    return Array.isArray(value) ? value : []
}

function continuationToken(item) {
    return item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token
}

function commentsContinuationToken(response) {
    const sections = response?.contents?.twoColumnWatchNextResults?.results?.results?.contents
    const section = arrayOrEmpty(sections).find(e => e?.itemSectionRenderer?.sectionIdentifier === 'comment-item-section')
    for (const item of arrayOrEmpty(section?.itemSectionRenderer.contents)) {
        const token = continuationToken(item)
        if (token) {
            return token
        }
    }
}

async function fetchNext(params) {
    // Share setup across concurrent requests, but allow a later retry if registration fails.
    try {
        originRuleReady ??= configureOriginRule()
        await originRuleReady
    } catch (error) {
        originRuleReady = undefined
        throw error
    }

    const body = {
        context: {
            client: {
                clientName: INNERTUBE_CLIENT_NAME,
                clientVersion: INNERTUBE_CLIENT_VERSION
            }
        },
        ...params
    }
    const response = await fetch(`${NEXT_URL}?key=${INNERTUBE_API_KEY}`, {
        method: "POST",
        credentials: "omit",
        redirect: "manual",
        headers: {
            "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
    })
    if (response.type === 'opaqueredirect') {
        return null
    }
    if (!response.ok) {
        throw new Error(`YouTube request failed with status ${response.status}`)
    }
    return response.json()
}
