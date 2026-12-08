import assert from "assert";
import express from "express";
import request from "supertest";
import sinon from "sinon";
import AuthManager from "../src/auth/AuthManager.js";
import { requireFirebaseAuth } from "../src/auth/requireFirebaseAuth.js";
import { GameRoom } from "../src/rooms/GameRoom.js";
import { clampRoomCapacity } from "../src/rooms/MatchMaker.js";
import MatchMaker from "../src/rooms/MatchMaker.js";
import PrivateMatchMaker from "../src/rooms/PrivateMatchMaker.js";
import { PrivateRoomController } from "../src/controllers/PrivateRoomController.js";
import { Scene } from "../src/models/Scene.js";
import { PrivateRoom } from "../src/models/PrivateRoom.js";
import { PrivateRoomLifecycleManager } from "../src/services/PrivateRoomLifecycleManager.js";
import { PrivateRoomValidator } from "../src/utils/PrivateRoomValidator.js";
import { InviteLookupRateLimiter } from "../src/utils/InviteLookupRateLimit.js";
import PasswordProtection from "../src/utils/PasswordProtection.js";
import { catchAllErrors, createCorsMiddleware, createReadinessHandler, isReady, parseAllowedOrigins } from "../src/app.config.js";
import { resolveMongoConnection } from "../src/utils/mongo.js";

describe("multiplayer security controls", () => {
    afterEach(() => sinon.restore());

    it("requires a verified Firebase token even when a client sends isAuthRequired=false", async () => {
        sinon.stub(AuthManager, "verifyToken").resolves(null);
        const create = GameRoom.prototype.onCreate;
        await assert.rejects(create.call({ roomName: "scene-id" } as unknown as GameRoom, {
            token: "forged-token",
            isAuthRequired: false,
            isCollaborative: false,
            simple: true,
            isPrivate: false,
        } as any), /Failed to create room/);
    });

    it("authorizes only scene owners, collaborators, public scenes, or signed Firebase admin claims", async () => {
        const findScene = sinon.stub(Scene, "findOne") as any;
        findScene.returns({ lean: async () => ({ UserID: "owner", Collaborators: ["collab@example.test"], IsPublic: false }) });
        assert.equal(await AuthManager.canAccessScene("507f1f77bcf86cd799439011", { uid: "owner" }), true);
        assert.equal(await AuthManager.canAccessScene("507f1f77bcf86cd799439011", { uid: "collaborator", email: "collab@example.test" }), true);
        assert.equal(await AuthManager.canAccessScene("507f1f77bcf86cd799439011", { uid: "stranger" }), false);
        assert.equal(await AuthManager.canAccessScene("not-an-object-id", { uid: "admin", admin: true }), true);
    });

    it("requires an active matching private-room record for invite-code joins", async () => {
        const findRoom = sinon.stub(PrivateRoom, "findOne") as any;
        findRoom.returns({ lean: async () => ({ _id: "private-room" }) });
        assert.equal(await AuthManager.canJoinRoom("507f1f77bcf86cd799439011", { uid: "guest" }, true, "AB12CD"), true);
        assert.equal(await AuthManager.canJoinRoom("bad-id", { uid: "guest" }, true, "AB12CD"), false);
        assert.equal(await AuthManager.canJoinRoom("507f1f77bcf86cd799439011", { uid: "guest" }, true), false);
    });

    it("rejects unauthenticated REST requests and accepts a verified identity", async () => {
        const verify = sinon.stub(AuthManager, "verifyToken");
        const app = express();
        app.get("/private", requireFirebaseAuth, (_req, res) => res.json({ uid: res.locals.firebaseUser?.uid }));

        verify.resolves(null);
        await request(app).get("/private").expect(401);
        await request(app).get("/private").set("Authorization", "Bearer bad").expect(401);

        verify.resolves({ uid: "firebase-user", email: "user@example.test" });
        await request(app).get("/private").set("Authorization", "Bearer valid").expect(200, { uid: "firebase-user" });
    });

    it("protects every active matchmaking and private-room REST router", async () => {
        const app = express();
        app.use("/match", MatchMaker.getRouter());
        app.use("/private-match", PrivateMatchMaker.getRouter());
        app.use("/private-rooms", new PrivateRoomController().getRouter());
        await request(app).post("/match/507f1f77bcf86cd799439011").send({}).expect(401);
        await request(app).post("/private-match/create").send({}).expect(401);
        await request(app).get("/private-rooms/my/rooms").expect(401);
    });

    it("resolves an authenticated private invite to the room ID used by the WebSocket join", async () => {
        const previousInstance = (MatchMaker as any).instance;
        sinon.stub(AuthManager, "verifyToken").resolves({ uid: "invitee", email: "invitee@example.test" });
        sinon.stub(AuthManager, "canJoinRoom").resolves(true);
        (MatchMaker as any).instance = {
            getRoomByInviteCode: async () => ({
                roomId: "colyseus-room-id",
                clients: 1,
                metadata: { isPrivate: true, inviteCode: "AB23CD" },
            }),
        };

        try {
            const app = express();
            app.use("/mp/api/match/scenes", MatchMaker.getRouter());
            await request(app)
                .get("/mp/api/match/scenes/507f1f77bcf86cd799439011/AB23CD")
                .expect(401);
            const response = await request(app)
                .get("/mp/api/match/scenes/507f1f77bcf86cd799439011/AB23CD")
                .set("Authorization", "Bearer valid-firebase-token")
                .expect(200);

            assert.equal(response.body.roomId, "colyseus-room-id");
            assert.equal(response.body.isPrivate, true);
            assert.equal(response.body.inviteCode, "AB23CD");
        } finally {
            (MatchMaker as any).instance = previousInstance;
        }
    });

    it("clamps public rooms to at most five clients", () => {
        assert.equal(clampRoomCapacity(5), 5);
        assert.equal(clampRoomCapacity(20), 5);
        assert.equal(clampRoomCapacity(1), 2);
        assert.equal(clampRoomCapacity(undefined), 5);
    });

    it("rejects private room capacities above five", () => {
        const result = PrivateRoomValidator.validateCreateRequest({
            sceneId: "507f1f77bcf86cd799439011",
            name: "Private room",
            maxPlayers: 6,
            settings: { allowWaitingList: true, autoStart: false },
        });
        assert.equal(result.isValid, false);
        assert.ok(result.errors.some(error => error.includes("cannot exceed 5")));
    });

    it("registers active GameRoom instances for private invite-code lifecycle updates", () => {
        const fakeRoom = { state: { inviteCode: "AB12CD" } };
        const rooms = (GameRoom as any).activeRooms as Map<string, unknown>;
        rooms.set("security-test-room", fakeRoom);
        try {
            const manager = PrivateRoomLifecycleManager.getInstance() as any;
            assert.equal(manager.findGameRoomByInviteCode("AB12CD"), fakeRoom);
            assert.equal(manager.findGameRoomByInviteCode("NOTFOUND"), null);
        } finally {
            rooms.delete("security-test-room");
        }
    });

    it("requires an explicit monitor password and enforces it when configured", async () => {
        const hidden = express();
        hidden.use("/colyseus", PasswordProtection.createBasicPasswordProtectionMiddleware(undefined));
        await request(hidden).get("/colyseus").expect(404);

        const protectedApp = express();
        protectedApp.use("/colyseus", PasswordProtection.createBasicPasswordProtectionMiddleware("test-secret"));
        protectedApp.get("/colyseus", (_req, res) => res.send("ok"));
        await request(protectedApp).get("/colyseus").expect(401);
        await request(protectedApp).get("/colyseus").auth("admin", "test-secret").expect(200, "ok");
    });

    it("requires an explicit production CORS allowlist and reports readiness only when dependencies are ready", () => {
        assert.throws(() => parseAllowedOrigins("", true), /CORS_ORIGINS/);
        assert.deepEqual(parseAllowedOrigins("https://stem.example, https://editor.example", true), [
            "https://stem.example",
            "https://editor.example",
        ]);
        assert.equal(isReady(true, true, true), true);
        assert.equal(isReady(true, false, true), false);
        assert.equal(isReady(false, true, true), false);
        assert.equal(isReady(true, true, false), false);
    });

    it("rate limits invitation lookups independently by Firebase UID and client IP", () => {
        const byUid = new InviteLookupRateLimiter(2, 60_000);
        assert.equal(byUid.check("same-user", "ip-1", 1000).allowed, true);
        assert.equal(byUid.check("same-user", "ip-2", 1001).allowed, true);
        assert.equal(byUid.check("same-user", "ip-3", 1002).allowed, false);

        const byIp = new InviteLookupRateLimiter(2, 60_000);
        assert.equal(byIp.check("user-1", "same-ip", 2000).allowed, true);
        assert.equal(byIp.check("user-2", "same-ip", 2001).allowed, true);
        assert.equal(byIp.check("user-3", "same-ip", 2002).allowed, false);
        assert.equal(byIp.check("user-3", "other-ip", 2003).allowed, true);
    });

    it("serves the reduced private-match info DTO behind Firebase auth", async () => {
        const previousInstance = (PrivateMatchMaker as any).instance;
        sinon.stub(AuthManager, "verifyToken").resolves({ uid: "verified-user" });
        (PrivateMatchMaker as any).instance = {
            getRoomInfo: async () => ({
                name: "Private Playtest",
                currentPlayers: 1,
                maxPlayers: 5,
                canJoin: true,
                canJoinWaitingList: false,
                inviteCode: "AB23CD",
                sceneId: "private-scene-id",
                ownerId: "private-owner-id",
                roomId: "colyseus-room-id",
                settings: { allowWaitingList: true, autoStart: true },
                waitingListCount: 3,
                isActive: true,
                createdAt: new Date(),
            }),
        };
        try {
            const app = express();
            app.use("/private-match", PrivateMatchMaker.getRouter());
            const response = await request(app).get("/private-match/info/AB23CD")
                .set("Authorization", "Bearer test-firebase-token")
                .expect(200);
            assert.deepEqual(response.body, {
                name: "Private Playtest",
                currentPlayers: 1,
                maxPlayers: 5,
                canJoin: true,
                canJoinWaitingList: false,
            });
            assert.ok(!JSON.stringify(response.body).includes("AB23CD"));
        } finally {
            (PrivateMatchMaker as any).instance = previousInstance;
        }
    });

    it("enforces the invitation info rate limit in the HTTP router", async () => {
        const previousInstance = (PrivateMatchMaker as any).instance;
        sinon.stub(AuthManager, "verifyToken").resolves({ uid: "invite-limit-user" });
        (PrivateMatchMaker as any).instance = { getRoomInfo: async (): Promise<null> => null };
        try {
            const app = express();
            app.set("trust proxy", 1);
            app.use("/private-match", PrivateMatchMaker.getRouter());
            for (let attempt = 0; attempt < 20; attempt += 1) {
                await request(app).get("/private-match/info/AB23CD")
                    .set("Authorization", "Bearer test-firebase-token")
                    .set("X-Forwarded-For", "203.0.113.42")
                    .expect(404);
            }
            const limited = await request(app).get("/private-match/info/AB23CD")
                .set("Authorization", "Bearer test-firebase-token")
                .set("X-Forwarded-For", "203.0.113.42")
                .expect(429);
            assert.ok(Number(limited.headers["retry-after"]) > 0);
        } finally {
            (PrivateMatchMaker as any).instance = previousInstance;
        }
    });

    it("does not log an invitation when private info lookup fails", async () => {
        const inviteCode = "AB23CD";
        sinon.stub(PrivateRoom, "findOne").rejects(new Error(`database query failed for ${inviteCode}`));
        const errorLog = sinon.stub(console, "error");
        await PrivateMatchMaker.prototype.getRoomInfo.call({} as any, inviteCode);
        assert.ok(!JSON.stringify(errorLog.args).includes(inviteCode));
    });

    it("allows only configured browser origins", async () => {
        const app = express();
        app.use(createCorsMiddleware(["https://stem.example"]));
        app.get("/health", (_req, res) => res.send("ok"));
        app.use(catchAllErrors);
        await request(app).get("/health").set("Origin", "https://stem.example")
            .expect(200).expect("Access-Control-Allow-Origin", "https://stem.example");
        await request(app).get("/health").set("Origin", "https://attacker.example").expect(403);
    });

    it("returns 503 from /ready while a dependency is unavailable and 200 when all are ready", async () => {
        let dependencies = { mongo: true, firebase: true, colyseus: true };
        const app = express();
        app.get("/ready", createReadinessHandler(() => isReady(
            dependencies.mongo,
            dependencies.firebase,
            dependencies.colyseus,
        )));
        dependencies.mongo = false;
        await request(app).get("/ready").expect(503, /not_ready/);
        dependencies.mongo = true;
        dependencies.firebase = false;
        await request(app).get("/ready").expect(503, /not_ready/);
        dependencies.firebase = true;
        dependencies.colyseus = false;
        await request(app).get("/ready").expect(503, /not_ready/);
        dependencies.colyseus = true;
        await request(app).get("/ready").expect(200, /ready/);
    });

    it("rejects missing and local MongoDB URIs in production while keeping the development fallback", () => {
        assert.throws(() => resolveMongoConnection({ NODE_ENV: "production" } as NodeJS.ProcessEnv), /MONGO_CONNECTION is required/);
        assert.throws(() => resolveMongoConnection({ NODE_ENV: "production", MONGO_CONNECTION: "mongodb://localhost:27017/stem" } as NodeJS.ProcessEnv), /must not point to a local/);
        assert.throws(() => resolveMongoConnection({ NODE_ENV: "production", MONGO_CONNECTION: "mongodb://127.0.0.1:27017/stem" } as NodeJS.ProcessEnv), /must not point to a local/);
        assert.equal(resolveMongoConnection({ NODE_ENV: "development" } as NodeJS.ProcessEnv), "mongodb://127.0.0.1:27017");
        assert.equal(resolveMongoConnection({ NODE_ENV: "production", MONGO_CONNECTION: "mongodb+srv://cluster.example.test/stem" } as NodeJS.ProcessEnv), "mongodb+srv://cluster.example.test/stem");
    });
});
