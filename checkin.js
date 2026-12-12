#!/usr/bin/env node

/**
 * ARKNIGHTS + ENDFIELD DAILY ATTENDANCE (Node.js)
 * Node.js port of ArkAndEndfieldCheckIn.js for use with GitHub Actions.
 * Reads credentials from environment variables instead of hardcoded constants.
 */

import crypto from 'crypto';

const ACCOUNT_TOKEN = (process.env.ACCOUNT_TOKEN || '').trim();
const DISCORD_WEBHOOK_URL = (process.env.DISCORD_WEBHOOK_URL || '').trim();

const CONSTANTS = {
    APP_CODE: '6eb76d4e13aa36e6',
    PLATFORM: '3',
    VNAME: '1.0.0',
    ENDFIELD_GAME_ID: '3',
    ARK_GAME_ID: '1',
    URLS: {
        GRANT: 'https://as.gryphline.com/user/oauth2/v2/grant',
        GENERATE_CRED: 'https://zonai.skport.com/web/v1/user/auth/generate_cred_by_code',
        REFRESH_TOKEN: 'https://zonai.skport.com/web/v1/auth/refresh',
        BINDING: 'https://zonai.skport.com/api/v1/game/player/binding',
        ENDFIELD_ATTENDANCE: 'https://zonai.skport.com/web/v1/game/endfield/attendance',
        ARK_ATTENDANCE: 'https://zonai.skport.com/api/v1/game/attendance',
    },
};

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Equivalent of GAS computeSign: HMAC-SHA256(signString, signToken) → hex → MD5 → hex
function computeSign(path, body, timestamp, signToken) {
    const headerObj = { platform: CONSTANTS.PLATFORM, timestamp, dId: '', vName: CONSTANTS.VNAME };
    const headersJson = JSON.stringify(headerObj);
    const signString = path + body + timestamp + headersJson;
    const hmacHex = crypto.createHmac('sha256', signToken).update(signString).digest('hex');
    return crypto.createHash('md5').update(hmacHex).digest('hex');
}

async function getOAuthCode(token) {
    const res = await fetch(CONSTANTS.URLS.GRANT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, appCode: CONSTANTS.APP_CODE, type: 0 }),
    });
    const json = await res.json();
    return (json.status === 0 && json.data?.code) ? json.data.code : null;
}

async function getCred(oauthCode) {
    const res = await fetch(CONSTANTS.URLS.GENERATE_CRED, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 1, code: oauthCode }),
    });
    const json = await res.json();
    return (json.code === 0 && json.data?.cred) ? json.data.cred : null;
}

async function getSignToken(cred) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const res = await fetch(CONSTANTS.URLS.REFRESH_TOKEN, {
        method: 'GET',
        headers: { cred, platform: CONSTANTS.PLATFORM, vname: CONSTANTS.VNAME, timestamp, 'sk-language': 'en' },
    });
    const json = await res.json();
    return (json.code === 0 && json.data?.token) ? json.data.token : null;
}

async function getPlayerBinding(cred, signToken) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const path = '/api/v1/game/player/binding';
    const signature = computeSign(path, '', timestamp, signToken);
    const res = await fetch(CONSTANTS.URLS.BINDING, {
        method: 'GET',
        headers: { cred, platform: CONSTANTS.PLATFORM, vname: CONSTANTS.VNAME, timestamp, 'sk-language': 'en', sign: signature },
    });
    const json = await res.json();
    const endfieldRoles = [];
    const arkUids = [];
    if (json.code === 0 && json.data?.list) {
        for (const app of json.data.list) {
            if (app.appCode === 'endfield' && app.bindingList) {
                for (const role of app.bindingList[0].roles) {
                    endfieldRoles.push(`${CONSTANTS.ENDFIELD_GAME_ID}_${role.roleId}_${role.serverId}`);
                }
            }
            if (app.appCode === 'arknights' && app.bindingList) {
                for (const binding of app.bindingList) {
                    if (binding.uid) arkUids.push(binding.uid);
                }
            }
        }
    }
    return { endfieldRoles, arkUids };
}

async function sendAttendance(cred, signToken, config) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const bodyStr = config.body ? JSON.stringify(config.body) : '';
    const signature = computeSign(config.path, bodyStr, timestamp, signToken);
    const headers = {
        cred, platform: CONSTANTS.PLATFORM, vname: CONSTANTS.VNAME, timestamp,
        'sk-language': 'zh_Hant', sign: signature, 'Content-Type': 'application/json',
    };
    if (config.extraHeaders) Object.assign(headers, config.extraHeaders);
    const options = { method: 'POST', headers };
    if (config.body) options.body = JSON.stringify(config.body);
    const res = await fetch(config.url, options);
    return res.json();
}

async function sendEndfieldAttendanceRequest(cred, signToken, gameRole) {
    return sendAttendance(cred, signToken, {
        path: '/web/v1/game/endfield/attendance',
        url: CONSTANTS.URLS.ENDFIELD_ATTENDANCE,
        extraHeaders: Object.assign(
            { origin: 'https://game.skport.com', referer: 'https://game.skport.com/' },
            gameRole ? { 'sk-game-role': gameRole } : {},
        ),
    });
}

async function sendArkAttendanceRequest(cred, signToken, uid) {
    const signInResponse = await sendAttendance(cred, signToken, {
        path: '/api/v1/game/attendance',
        url: CONSTANTS.URLS.ARK_ATTENDANCE,
        body: { uid: String(uid) },
    });
    if (signInResponse.code !== 0) return signInResponse;

    // Fetch reward info via GET
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const path = '/api/v1/game/attendance';
    const params = `gameId=${CONSTANTS.ARK_GAME_ID}&uid=${uid}`;
    const signature = computeSign(path, params, timestamp, signToken);
    const queryRes = await fetch(`${CONSTANTS.URLS.ARK_ATTENDANCE}?${params}`, {
        method: 'GET',
        headers: { cred, platform: CONSTANTS.PLATFORM, vname: CONSTANTS.VNAME, timestamp, 'sk-language': 'zh_Hant', sign: signature },
    });
    const queryJson = await queryRes.json();
    return { code: 0, data: queryJson.data };
}

function parseRewards(data) {
    if (!data) return 'Unknown';
    if (data.reward) return `${data.reward.name} x${data.reward.count}`;
    if (data.awardIds && data.resourceInfoMap) {
        return data.awardIds
            .map(a => { const item = data.resourceInfoMap[a.id]; return item ? `${item.name} x${item.count}` : a.id; })
            .join(', ');
    }
    if (data.records?.length > 0 && data.resourceInfoMap) {
        const latest = data.records[0];
        const info = data.resourceInfoMap[latest.resourceId];
        return `${info ? info.name : latest.resourceId} x${latest.count}`;
    }
    return 'No rewards data found';
}

function buildResult(gameName, roleId, json) {
    const code = json.code;
    const msg = json.message || '';
    if (code === 0) {
        const rewards = parseRewards(json.data);
        console.log(`[${gameName}] Success: ${rewards}`);
        return { game: gameName, roleId, status: 'success', text: `✅ Signed in!\n**Rewards:** ${rewards}` };
    }
    if (code === 1001 || code === 10001 || msg.toLowerCase().includes('already')) {
        console.log(`[${gameName}] Already signed in today.`);
        return { game: gameName, roleId, status: 'already', text: '🟡 Already signed in today.' };
    }
    if (code === 10002) {
        console.log(`[${gameName}] Token Expired.`);
        return { game: gameName, roleId, status: 'error', text: '🔴 Token expired. Please update ACCOUNT_TOKEN.' };
    }
    console.log(`[${gameName}] Unknown API Error: ${msg}`);
    return { game: gameName, roleId, status: 'error', text: `🔴 Error: ${msg || code}` };
}

async function sendDiscordWebhook(embeds) {
    if (!DISCORD_WEBHOOK_URL) return;
    console.log('Sending Discord webhook...');
    const payload = { username: 'SKPORT Assistant', avatar_url: 'https://assets.skport.com/assets/favicon.ico', embeds };
    const maxRetries = 5;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const res = await fetch(DISCORD_WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        if (res.status === 200 || res.status === 204) { console.log('Discord webhook sent.'); return; }
        if (res.status === 429) {
            let retryAfterMs = 5000;
            try { const body = await res.json(); if (body.retry_after) retryAfterMs = Math.ceil(body.retry_after) + 500; } catch (_) {}
            console.log(`Discord rate limited. Retrying in ${retryAfterMs}ms (attempt ${attempt}/${maxRetries})`);
            await sleep(retryAfterMs);
            continue;
        }
        console.error(`Discord webhook failed with status ${res.status}`);
        return;
    }
    console.error('Failed to send Discord webhook after retries.');
}

async function sendSummaryWebhook(results) {
    if (!results.length) return;
    const embeds = results.map(r => ({
        title: `${r.game} Attendance`,
        description: r.text,
        color: r.status === 'success' ? 5763719 : r.status === 'already' ? 16776960 : 15548997,
        timestamp: new Date().toISOString(),
        footer: { text: String(r.roleId) },
    }));
    await sendDiscordWebhook(embeds);
}

async function main() {
    if (!ACCOUNT_TOKEN) throw new Error('ACCOUNT_TOKEN environment variable is required');

    console.log('Starting Check-in...');
    const maxRetries = 3;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const oauthCode = await getOAuthCode(decodeURIComponent(ACCOUNT_TOKEN));
            if (!oauthCode) throw new Error('Failed to get OAuth Code (Check ACCOUNT_TOKEN)');

            const cred = await getCred(oauthCode);
            if (!cred) throw new Error('Failed to get Credential');

            const signToken = await getSignToken(cred);
            if (!signToken) throw new Error('Failed to get Sign Token');

            const { endfieldRoles, arkUids } = await getPlayerBinding(cred, signToken);
            const results = [];

            for (const gameRole of endfieldRoles) {
                console.log('Endfield role: ' + gameRole);
                const response = await sendEndfieldAttendanceRequest(cred, signToken, gameRole);
                results.push(buildResult('Endfield', gameRole, response));
                await sleep(500);
            }

            for (const uid of arkUids) {
                console.log('Arknights uid: ' + uid);
                const response = await sendArkAttendanceRequest(cred, signToken, uid);
                results.push(buildResult('Arknights', uid, response));
                await sleep(500);
            }

            await sendSummaryWebhook(results);

            const hasErrors = results.some(r => r.status === 'error');
            if (hasErrors) process.exit(1);
            return;
        } catch (e) {
            console.error(`Attempt ${attempt}/${maxRetries} failed: ${e.message}`);
            if (attempt < maxRetries) {
                await sleep(attempt * 10000);
            } else {
                await sendDiscordWebhook([{ title: 'Script Error', description: e.message, color: 15548997, timestamp: new Date().toISOString() }]);
                process.exit(1);
            }
        }
    }
}

main();
