import { Collection, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import config from '../../src/config/configLoader.js';
import database from '../../src/repositories/database.js';
import availabilityRepository from '../../src/repositories/availabilityRepository.js';
import gameRecruitmentRepository from '../../src/repositories/gameRecruitmentRepository.js';
import gameRepository from '../../src/repositories/gameRepository.js';
import gameInterestRepository from '../../src/repositories/gameInterestRepository.js';
import handleScheduleMemberInteraction from '../../src/interactions/scheduleMemberInteractionHandler.js';
import { ActivitySessionService } from '../../src/services/activitySessionService.js';
import gameRecruitmentService from '../../src/services/gameRecruitmentService.js';
import reminderService from '../../src/services/reminderService.js';
import scheduleService from '../../src/services/scheduleService.js';
import webServer from '../../src/services/webServer.js';

const BASE = '/api/activity/schedule';
const GUILD_ID = 'integration-guild';
const MONDAY = '2026-09-07';
const TUESDAY = '2026-09-08';
const SESSION_SECRET = 'integration-test-session-secret-not-for-production';

describe('Activity HTTP / authentication / SQLite integration', () => {
    let originalConfig;
    let originalApp;
    let guild;
    let sessionService;
    let externalFetch;
    let originalEvents;

    beforeEach(() => {
        originalConfig = config.config;
        originalApp = webServer.app;
        originalEvents = reminderService.calendarEvents;
        reminderService.calendarEvents = new Map();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-09-05T00:00:00Z'));
        externalFetch = vi.fn().mockRejectedValue(new Error('External HTTP is forbidden in integration tests'));
        vi.stubGlobal('fetch', externalFetch);
        database.close();
        database.initialize(':memory:');
        config.config = {
            discord: { clientId: 'integration-app', clientSecret: 'test-only-client-secret', token: 'test-only-bot-token' },
            activity: { enabled: true, sessionSecret: SESSION_SECRET, sessionTtlSeconds: 300 },
            webui: { enabled: true }
        };
        const cache = new Collection([
            ['self', { id: 'self', displayName: 'ペンギン', user: { id: 'self', bot: false } }],
            ['other', { id: 'other', displayName: 'あざらし', user: { id: 'other', bot: false } }],
            ['bot', { id: 'bot', displayName: 'Bot', user: { id: 'bot', bot: true } }]
        ]);
        guild = {
            id: GUILD_ID, memberCount: cache.size,
            members: { cache, fetch: vi.fn(async ({ user } = {}) => user ? cache.get(user) : cache) },
            channels: { cache: new Collection() }, roles: { cache: new Collection() }
        };
        const discordClient = {
            guilds: { fetch: vi.fn(async id => id === GUILD_ID ? guild : null) }
        };
        sessionService = new ActivitySessionService({ secret: SESSION_SECRET, ttlSeconds: 300 });
        webServer.initialize({ discordClient });
    });

    afterEach(() => {
        const externalCalls = externalFetch.mock.calls.length;
        database.close();
        config.config = originalConfig;
        webServer.app = originalApp;
        reminderService.calendarEvents = originalEvents;
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.useRealTimers();
        expect(externalCalls).toBe(0);
    });

    function authorized(httpRequest, userId = 'self') {
        const token = sessionService.issue({ userId, guildId: GUILD_ID, instanceId: 'integration-instance' });
        return httpRequest.set('Authorization', `Bearer ${token}`);
    }

    async function readMonth() {
        const result = await authorized(request(webServer.app).get(`${BASE}/month?offset=0`));
        expect(result.status).toBe(200);
        expect(result.headers['cache-control']).toBe('no-store');
        return result.body;
    }

    it('確定予定APIは実署名と現所属・チャンネル権限でJSON保存済み予定を分離する', async () => {
        let canRead = true;
        guild.channels.cache.set('readable', {
            id: 'readable', name: 'ゲーム', guildId: GUILD_ID, isTextBased: () => true,
            permissionsFor: () => new PermissionsBitField(canRead ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] : [])
        });
        for (const [id, guildId, channelId] of [['notified', GUILD_ID, 'readable'], ['foreign', 'other', 'readable'], ['deleted', GUILD_ID, 'missing']]) {
            reminderService.calendarEvents.set(id, { id, guildId, channelId, remindAt: '2026-08-31T15:00:00Z', originalContent: '開催確定' });
        }
        expect((await request(webServer.app).get(`${BASE}/calendar`)).status).toBe(401);
        const response = await authorized(request(webServer.app).get(`${BASE}/calendar`));
        expect(response.status).toBe(200);
        expect(response.body.events).toEqual([expect.objectContaining({ id: 'notified', localDate: '2026-09-01', content: '開催確定' })]);
        expect(response.body.month).toMatchObject({ year: 2026, month: 9, timezone: 'Asia/Tokyo' });
        expect(response.headers['cache-control']).toBe('no-store');
        canRead = false;
        expect((await authorized(request(webServer.app).get(`${BASE}/calendar`))).body.events).toEqual([]);
        expect((await authorized(request(webServer.app).get(`${BASE}/calendar?channelId=readable`))).status).toBe(404);
        expect((await authorized(request(webServer.app).get(`${BASE}/calendar?year=2026&month=13`))).status).toBe(400);
        guild.members.cache.delete('self');
        expect((await authorized(request(webServer.app).get(`${BASE}/calendar`))).status).toBe(403);
    });

    it('候補APIは実DBのゲーム希望者の人数と名前を返し他guildのゲームを拒否する', async () => {
        const game = gameRepository.registerChannel({ guildId: GUILD_ID, channelId: 'game-channel', channelName: 'game', parentCategoryId: 'category' });
        const foreign = gameRepository.registerChannel({ guildId: 'foreign', channelId: 'foreign-channel', channelName: 'foreign', parentCategoryId: 'category' });
        const month = await readMonth();
        const slot = month.slots.find(item => item.localDate === MONDAY);
        for (const [userId, status] of [['self', 'available'], ['other', 'unavailable']]) {
            gameInterestRepository.replacePreferencesForGames({ guildId: GUILD_ID, userId, gameIds: [game.id], preferredGameIds: [game.id] });
            await putStatus(month.month.id, slot.id, status, userId);
        }
        const games = await authorized(request(webServer.app).get(`${BASE}/candidate-games`));
        expect(games.body.games.map(item => item.id)).toEqual([game.id]);
        const result = await authorized(request(webServer.app).get(`${BASE}/candidates?offset=0&gameId=${game.id}`));
        expect(result.status).toBe(200);
        expect(result.body.candidates).toEqual([expect.objectContaining({ availableCount: 1, unavailableCount: 1, recruitment: null,
            members: expect.arrayContaining([{ userId: 'self', displayName: 'ペンギン', status: 'available' }, { userId: 'other', displayName: 'あざらし', status: 'unavailable' }])
        })]);
        expect((await authorized(request(webServer.app).get(`${BASE}/candidates?gameId=${foreign.id}`))).status).toBe(404);
        const foreignMonth = scheduleService.ensureMonth('foreign', 2026, 9);
        expect((await authorized(request(webServer.app).post(`${BASE}/recruitments`)).send({ monthId: foreignMonth.id, gameId: game.id, slotId: slot.id })).status).toBe(404);
    });

    async function readDay(monthId, date = MONDAY) {
        const result = await authorized(request(webServer.app).get(`${BASE}/months/${monthId}/days/${date}`));
        expect(result.status).toBe(200);
        return result.body;
    }

    function putStatus(monthId, slotId, status, userId = 'self') {
        return authorized(request(webServer.app).put(`${BASE}/months/${monthId}/slots/${slotId}`), userId)
            .send({ status });
    }

    it.each(['Activity', '従来パネル'])('%sの募集者を参加者として投稿し、開催確定と参加変更に反映する', async entry => {
        const game = gameRepository.registerChannel({
            guildId: GUILD_ID, channelId: 'game-channel', channelName: 'game',
            parentCategoryId: 'category', roleId: 'game-role'
        });
        const confirmationEmoji = { id: 'confirm', name: 'partyparrot' };
        const message = {
            id: 'recruitment-message', guild, channelId: 'game-channel', reactions: { cache: new Collection() },
            react: vi.fn(), edit: vi.fn(), reply: vi.fn()
        };
        const send = vi.fn().mockResolvedValue(message);
        guild.channels = { cache: new Collection([['game-channel', { id: 'game-channel', send }]]) };
        guild.roles = { cache: new Collection([['game-role', { id: 'game-role' }]]) };
        guild.emojis = { cache: new Collection([[confirmationEmoji.id, confirmationEmoji]]) };
        vi.spyOn(reminderService, 'createReminder').mockResolvedValue({ id: 'reminder' });

        const month = await readMonth();
        const slot = month.slots.find(item => item.localDate === MONDAY);
        gameInterestRepository.replacePreferencesForGames({
            guildId: GUILD_ID, userId: 'other', gameIds: [game.id], preferredGameIds: [game.id]
        });
        await putStatus(month.month.id, slot.id, 'available', 'other');
        if (entry === 'Activity') {
            const result = await authorized(request(webServer.app).post(`${BASE}/recruitments`))
                .send({ monthId: month.month.id, gameId: game.id, slotId: slot.id });
            expect(result.status).toBe(201);
        } else {
            await handleScheduleMemberInteraction({
                customId: `schedule-user:candidate-recruit:${month.month.id}:${game.id}:0:${slot.id}`,
                inGuild: () => true, guild, user: guild.members.cache.get('self').user,
                deferUpdate: vi.fn(), editReply: vi.fn()
            });
        }
        const recruitmentId = gameRecruitmentRepository.findByMessageId(message.id).id;

        const fields = mock => mock.mock.lastCall[0].embeds[0].toJSON().fields;
        expect(fields(send)).toContainEqual({ name: '👍 参加者 (1人)', value: '<@self>', inline: true });
        expect(gameRecruitmentRepository.findById(recruitmentId).creator_auto_attending).toBe(1);

        function addReaction(emoji, userId) {
            const user = guild.members.cache.get(userId).user;
            const users = new Collection([[user.id, user]]);
            const reaction = { emoji, message, users: { fetch: async () => users } };
            message.reactions.cache.set(emoji.id ?? emoji.name, reaction);
            return gameRecruitmentService.handleReactionChange(reaction, user);
        }

        await addReaction({ name: '👍' }, 'other');
        expect(fields(message.edit)).toContainEqual({ name: '👍 参加者 (2人)', value: '<@self>\n<@other>', inline: true });
        expect(await addReaction(confirmationEmoji, 'self')).toMatchObject({ confirmed: true });
        expect(gameRecruitmentRepository.findById(recruitmentId).confirmed_by_user_id).toBe('self');

        await addReaction({ name: '❌' }, 'self');
        expect(fields(message.edit)).toEqual(expect.arrayContaining([
            { name: '👍 参加者 (1人)', value: '<@other>', inline: true },
            { name: '❌ 参加不可 (1人)', value: '<@self>', inline: true }
        ]));
        expect(gameRecruitmentRepository.findById(recruitmentId).creator_auto_attending).toBe(0);

        const declining = message.reactions.cache.get('❌');
        declining.users.fetch = async () => new Collection();
        await gameRecruitmentService.handleReactionChange(declining, guild.members.cache.get('self').user, { removed: true });
        expect(fields(message.edit)).toEqual(expect.arrayContaining([
            { name: '👍 参加者 (1人)', value: '<@other>', inline: true },
            { name: '❌ 参加不可 (0人)', value: 'なし', inline: true }
        ]));
    });

    it('月表示→詳細→本人保存→範囲確認→復元が実DBを介して共有表示へ反映される', async () => {
        const template = availabilityRepository.ensureDefaultTemplates(GUILD_ID)
            .find(item => item.slot_key === 'weekday-night');
        availabilityRepository.setBasicStatus({
            guildId: GUILD_ID, userId: 'self', templateId: template.id, dayRule: '1', status: 'available'
        });
        const first = await readMonth();
        expect(first).toMatchObject({
            month: { year: 2026, month: 9, timezone: 'Asia/Tokyo' },
            memberCount: 2, selfUserId: 'self', today: '2026-09-05'
        });
        const monday = first.slots.find(slot => slot.localDate === MONDAY);
        const tuesday = first.slots.find(slot => slot.localDate === TUESDAY);
        expect(monday).toMatchObject({
            selfStatus: 'available', counts: { available: 1, maybe: 0, unavailable: 0, unset: 1 }
        });
        const initialDay = await readDay(first.month.id);
        expect(initialDay.slots[0].members).toEqual([
            { userId: 'self', displayName: 'ペンギン', status: 'available', isSelf: true },
            { userId: 'other', displayName: 'あざらし', status: 'unregistered', isSelf: false }
        ]);
        expect((await putStatus(first.month.id, monday.id, 'maybe', 'other')).status).toBe(200);
        expect((await putStatus(first.month.id, monday.id, 'unavailable')).body)
            .toEqual({ slotId: monday.id, status: 'unavailable' });
        expect((await putStatus(first.month.id, tuesday.id, 'maybe')).status).toBe(200);
        const changed = await readMonth();
        expect(changed.slots.find(slot => slot.id === monday.id)).toMatchObject({
            selfStatus: 'unavailable', counts: { available: 0, maybe: 1, unavailable: 1, unset: 0 }
        });
        const range = { monthId: first.month.id, startDate: MONDAY, endDate: TUESDAY };
        const preview = await authorized(request(webServer.app).post(`${BASE}/range-reset/preview`)).send(range);
        expect(preview.status).toBe(200);
        expect(preview.body).toMatchObject({ ...range, slotCount: 2 });
        expect(preview.body.revision).toMatch(/^[a-f0-9]{64}$/);
        const reset = await authorized(request(webServer.app).post(`${BASE}/range-reset`))
            .send({ ...range, revision: preview.body.revision });
        expect(reset.status).toBe(200);
        expect(reset.body).toEqual({ slotCount: 2 });
        const restored = await readMonth();
        expect(restored.slots.find(slot => slot.id === monday.id)).toMatchObject({
            selfStatus: 'available', counts: { available: 1, maybe: 1, unavailable: 0, unset: 0 }
        });
        expect((await readDay(first.month.id, TUESDAY)).slots[0].members[0].status).toBe('unset');
        expect((await readDay(first.month.id)).slots[0].members[1].status).toBe('maybe');
        expect(guild.members.fetch).toHaveBeenCalledWith({ user: 'self', force: true });
    });

    it.each([{ userId: 'other' }, { guildId: 'other-guild' }])('本文から認証本人やguildを上書きできない: %j', async extra => {
        const month = await readMonth();
        const slot = month.slots.find(item => item.localDate === MONDAY);
        const update = await authorized(request(webServer.app).put(`${BASE}/months/${month.month.id}/slots/${slot.id}`))
            .send({ status: 'available', ...extra });
        expect(update.status).toBe(400);
        const range = { monthId: month.month.id, startDate: MONDAY, endDate: MONDAY, ...extra };
        expect((await authorized(request(webServer.app).post(`${BASE}/range-reset/preview`)).send(range)).status).toBe(400);
        expect((await authorized(request(webServer.app).post(`${BASE}/range-reset`))
            .send({ ...range, revision: 'a'.repeat(64) })).status).toBe(400);
        expect((await authorized(request(webServer.app).post(`${BASE}/range-edit/preview`)).send(range)).status).toBe(400);
        expect((await authorized(request(webServer.app).post(`${BASE}/range-edit`)).send({ ...range,
            revision: 'a'.repeat(64), changes: [{ slotId: slot.id, status: 'unavailable' }] })).status).toBe(400);
        expect((await readDay(month.month.id)).slots[0].members.map(member => member.status))
            .toEqual(['unregistered', 'unregistered']);
    });

    it('他guildの月・slotを指定しても読み書きできない', async () => {
        const ownMonth = await readMonth();
        const foreignMonth = scheduleService.ensureMonth('foreign-guild', 2026, 9);
        const foreignSlot = availabilityRepository.listMonthSlots('foreign-guild', foreignMonth.id)[0];
        availabilityRepository.setUserSlotStatus({
            guildId: 'foreign-guild', userId: 'self', slotId: foreignSlot.id, status: 'maybe'
        });
        expect((await putStatus(ownMonth.month.id, foreignSlot.id, 'available')).status).toBe(404);
        expect((await putStatus(foreignMonth.id, foreignSlot.id, 'available')).status).toBe(404);
        expect((await authorized(request(webServer.app)
            .get(`${BASE}/months/${foreignMonth.id}/days/2026-09-01`))).status).toBe(404);
        expect(availabilityRepository.findUserSlot('foreign-guild', 'self', foreignSlot.id).status).toBe('maybe');
    });

    it('プレビュー後に本人が保存すると旧revisionは409となり更新を消さない', async () => {
        const month = await readMonth();
        const slot = month.slots.find(item => item.localDate === MONDAY);
        const range = { monthId: month.month.id, startDate: MONDAY, endDate: MONDAY };
        const preview = await authorized(request(webServer.app).post(`${BASE}/range-reset/preview`)).send(range);
        expect(preview.status).toBe(200);
        expect((await putStatus(month.month.id, slot.id, 'unavailable')).status).toBe(200);
        const stale = await authorized(request(webServer.app).post(`${BASE}/range-reset`))
            .send({ ...range, revision: preview.body.revision });
        expect(stale.status).toBe(409);
        expect(stale.body.error.code).toBe('RESET_CONFLICT');
        expect((await readDay(month.month.id)).slots[0].members[0].status).toBe('unavailable');
    });

    it('実HTTPで月全体の一括保存と枠別の連続保存を行い、他人の予定を維持する', async () => {
        const month = await readMonth();
        const monday = month.slots.find(slot => slot.localDate === MONDAY);
        const tuesday = month.slots.find(slot => slot.localDate === TUESDAY);
        await putStatus(month.month.id, monday.id, 'maybe', 'other');
        const range = { monthId: month.month.id, startDate: '2026-09-01', endDate: '2026-09-30' };
        const preview = await authorized(request(webServer.app).post(`${BASE}/range-edit/preview`)).send(range);
        expect(preview.status).toBe(200);
        expect(preview.body.slotCount).toBe(month.slots.length);
        expect((await readMonth()).slots.every(slot => slot.selfStatus === 'unregistered')).toBe(true);
        const bulk = { ...range, revision: preview.body.revision,
            changes: preview.body.slots.map(slot => ({ slotId: slot.id, status: 'unavailable' })) };
        expect(Buffer.byteLength(JSON.stringify(bulk))).toBeLessThan(8192);
        const result = await authorized(request(webServer.app).post(`${BASE}/range-edit`)).send(bulk);
        expect(result.status).toBe(200);
        expect(result.body.slotCount).toBe(month.slots.length);
        expect((await readMonth()).slots.every(slot => slot.selfStatus === 'unavailable')).toBe(true);
        expect(availabilityRepository.findUserSlot(GUILD_ID, 'other', monday.id).status).toBe('maybe');
        const current = await authorized(request(webServer.app).post(`${BASE}/range-edit/preview`)).send(range);
        const changes = [{ slotId: monday.id, status: 'available' }, { slotId: tuesday.id, status: 'unset' }];
        expect((await authorized(request(webServer.app).post(`${BASE}/range-edit`))
            .send({ ...range, revision: current.body.revision, changes })).status).toBe(200);
        const updated = await readMonth();
        expect(updated.slots.find(slot => slot.id === monday.id).selfStatus).toBe('available');
        expect(updated.slots.find(slot => slot.id === tuesday.id).selfStatus).toBe('unset');
        expect(updated.slots.filter(slot => !changes.some(change => change.slotId === slot.id))
            .every(slot => slot.selfStatus === 'unavailable')).toBe(true);
    });

    it('範囲編集APIは範囲外・本人の上書き・古いrevisionを無変更で拒否する', async () => {
        const month = await readMonth();
        const monday = month.slots.find(slot => slot.localDate === MONDAY);
        const tuesday = month.slots.find(slot => slot.localDate === TUESDAY);
        const range = { monthId: month.month.id, startDate: MONDAY, endDate: MONDAY };
        const preview = await authorized(request(webServer.app).post(`${BASE}/range-edit/preview`)).send(range);
        const input = { ...range, revision: preview.body.revision, changes: [{ slotId: monday.id, status: 'available' }] };
        for (const changes of [[...input.changes, { slotId: tuesday.id, status: 'maybe' }],
            [{ ...input.changes[0], userId: 'other' }], [{ ...input.changes[0], status: 'invalid' }]]) {
            expect((await authorized(request(webServer.app).post(`${BASE}/range-edit`)).send({ ...input, changes })).status).toBe(400);
        }
        expect(availabilityRepository.findUserSlot(GUILD_ID, 'self', monday.id).source).toBeNull();
        await putStatus(month.month.id, monday.id, 'unavailable');
        const stale = await authorized(request(webServer.app).post(`${BASE}/range-edit`)).send(input);
        expect(stale.status).toBe(409);
        expect(stale.body.error.code).toBe('RANGE_CONFLICT');
        expect((await readDay(month.month.id)).slots[0].members[0].status).toBe('unavailable');
    });

    it('実署名の改ざん・期限切れは所属照会前に拒否する', async () => {
        const token = sessionService.issue({ userId: 'self', guildId: GUILD_ID, instanceId: 'integration-instance' });
        const forged = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`;
        expect((await request(webServer.app).get(`${BASE}/month`).set('Authorization', `Bearer ${forged}`)).status).toBe(401);
        vi.setSystemTime(new Date('2026-09-05T00:05:00Z'));
        const expired = await request(webServer.app).get(`${BASE}/month`).set('Authorization', `Bearer ${token}`);
        expect(expired.status).toBe(401);
        expect(expired.body.error.code).toBe('session_expired');
        expect(guild.members.fetch).not.toHaveBeenCalled();
    });
});
