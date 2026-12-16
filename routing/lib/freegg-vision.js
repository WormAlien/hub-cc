'use strict';
// FreeGG Sol rejects the explicit disabled-reasoning wire on image requests.
// Identity is supplied by the validated public route, never inferred from content.
function prepareFreeggVision(body, identity) {
    if (identity.provider !== 'freegg' || identity.model !== 'gpt-6.1-sol'
        || body.reasoning_effort !== 'none' || !Array.isArray(body.messages)
        || !body.messages.some(message => Array.isArray(message.content)
            && message.content.some(part => part && part.type === 'image_url'))) return body;
    const result = { ...body };
    delete result.reasoning_effort;
    return result;
}
module.exports = { prepareFreeggVision };
