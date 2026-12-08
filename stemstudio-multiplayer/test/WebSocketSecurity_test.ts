import assert from "assert";
import type { IncomingMessage } from "http";
import sinon from "sinon";
import AuthManager from "../src/auth/AuthManager.js";
import { GameRoom } from "../src/rooms/GameRoom.js";
import {
    createWebSocketVerifyClient,
    parseAllowOriginlessClients,
    parseWebSocketAllowedOrigins,
} from "../src/security/WebSocketSecurity.js";

const handshake = (
    verifier: ReturnType<typeof createWebSocketVerifyClient>,
    origin: string | undefined,
    url = "/process/room-id?sessionId=session-1",
): Promise<{ accepted: boolean; statusCode?: number; message?: string }> => new Promise(resolve => {
    const req = { url, headers: origin === undefined ? {} : { origin } } as IncomingMessage;
    verifier({ origin: origin || "", secure: true, req }, (accepted, statusCode, message) => {
        resolve({
            accepted,
            ...(statusCode === undefined ? {} : { statusCode }),
            ...(message === undefined ? {} : { message }),
        });
    });
});

describe("Colyseus WebSocket handshake security", () => {
    afterEach(() => sinon.restore());

    it("accepts an exact allowlisted origin", async () => {
        const verifier = createWebSocketVerifyClient({
            allowedOrigins: ["https://studio.example.test"],
            allowOriginlessClients: false,
        });
        assert.deepEqual(await handshake(verifier, "https://studio.example.test"), { accepted: true });
    });

    it("rejects unknown, similar, and path-appended origins", async () => {
        const verifier = createWebSocketVerifyClient({
            allowedOrigins: ["https://studio.example.test"],
            allowOriginlessClients: false,
        });
        assert.equal((await handshake(verifier, "https://evil-studio.example.test")).statusCode, 403);
        assert.equal((await handshake(verifier, "https://studio.example.test:444")).statusCode, 403);
        assert.equal((await handshake(verifier, "https://studio.example.test/path")).statusCode, 403);
    });

    it("rejects missing Origin by default and only permits it when explicitly enabled", async () => {
        const disabled = createWebSocketVerifyClient({
            allowedOrigins: ["https://studio.example.test"],
            allowOriginlessClients: false,
        });
        assert.equal((await handshake(disabled, undefined)).statusCode, 403);
        assert.equal(parseAllowOriginlessClients(undefined), false);
        assert.equal(parseAllowOriginlessClients("true"), true);
        assert.throws(() => parseAllowOriginlessClients("maybe"), /must be either true or false/);
    });

    it("requires Firebase-authenticated room reservation for originless native clients", async () => {
        const verifyToken = sinon.stub(AuthManager, "verifyToken");
        verifyToken.withArgs("valid-firebase-token").resolves({ uid: "native-user" });
        verifyToken.withArgs("bad-token").resolves(null);
        const room: any = {
            hasReservedSeat: () => true,
            reservedSeats: {
                "session-1": [{ token: "valid-firebase-token" }, undefined, false, false],
            },
        };
        const verifier = createWebSocketVerifyClient({
            allowedOrigins: [],
            allowOriginlessClients: true,
            getRoomById: () => room,
        });
        assert.deepEqual(await handshake(verifier, undefined), { accepted: true });

        room.reservedSeats["session-1"][0].token = "bad-token";
        assert.equal((await handshake(verifier, undefined)).statusCode, 401);
        room.reservedSeats["session-1"][0].token = "";
        assert.equal((await handshake(verifier, undefined)).statusCode, 401);
    });

    it("allows native reconnection only with the reserved Firebase-authenticated session token", async () => {
        const room: any = {
            hasReservedSeat: (_sessionId: string, token?: string | null) => token === "reconnect-secret",
            reservedSeats: { "session-1": [true, undefined, false, true] as [any, any, boolean, boolean] },
            _reconnections: { "reconnect-secret": ["session-1", {}] as [string, unknown] },
        };
        const verifier = createWebSocketVerifyClient({
            allowedOrigins: [],
            allowOriginlessClients: true,
            getRoomById: () => room,
        });
        assert.deepEqual(
            await handshake(verifier, undefined, "/process/room-id?sessionId=session-1&reconnectionToken=reconnect-secret"),
            { accepted: true },
        );
        assert.equal((await handshake(verifier, undefined)).statusCode, 401);
    });

    it("loads exact development origins and rejects localhost in production", () => {
        const development = parseWebSocketAllowedOrigins("https://staging.example.test", false);
        assert.ok(development.includes("http://localhost:3000"));
        assert.ok(development.includes("https://staging.example.test"));
        assert.throws(() => parseWebSocketAllowedOrigins("", true), /must configure production/);
        assert.throws(() => parseWebSocketAllowedOrigins("http://localhost:3000,https://studio.example.test", true), /only allowed outside production/);
        assert.deepEqual(parseWebSocketAllowedOrigins("https://studio.example.test", true), ["https://studio.example.test"]);
        assert.throws(() => parseWebSocketAllowedOrigins("https://studio.example.test/path", true), /exact HTTP\(S\) origins/);
    });

    it("does not let an allowed Origin bypass Firebase room authentication", async () => {
        sinon.stub(AuthManager, "verifyToken").resolves(null);
        const onJoin = GameRoom.prototype.onJoin;
        await assert.rejects(onJoin.call({ roomName: "507f1f77bcf86cd799439011", isPrivate: false } as any, {} as any, {
            token: "invalid-firebase-token",
        }), /Authentication or scene authorization failed/);
    });
});
