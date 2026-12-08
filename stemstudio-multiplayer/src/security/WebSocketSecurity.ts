import type { IncomingMessage } from "http";
import { matchMaker } from "@colyseus/core";
import AuthManager from "../auth/AuthManager.js";

type VerifyClientInfo = { origin: string; secure: boolean; req: IncomingMessage };
type VerifyClientCallback = (accepted: boolean, statusCode?: number, message?: string) => void;
type ReservedRoom = {
    hasReservedSeat?: (sessionId: string, reconnectionToken?: string | null) => boolean;
    reservedSeats?: Record<string, [any, any, boolean?, boolean?]>;
    _reconnections?: Record<string, [string, unknown]>;
};

const DEVELOPMENT_ORIGINS = [
    "http://localhost:3000",
    "http://localhost:8080",
    "http://127.0.0.1:3000",
];

const isLoopbackOrigin = (origin: string): boolean => {
    try {
        const hostname = new URL(origin).hostname.toLowerCase();
        return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
    } catch {
        return false;
    }
};

export function parseWebSocketAllowedOrigins(
    value = process.env.WEBSOCKET_ALLOWED_ORIGINS ?? process.env.CORS_ORIGINS,
    isProduction = process.env.NODE_ENV === "production",
): string[] {
    const configured = (value || "").split(",").map(origin => origin.trim()).filter(Boolean);
    const validated = configured.map(origin => {
        let parsed: URL;
        try {
            parsed = new URL(origin);
        } catch {
            throw new Error(`Invalid WebSocket allowed origin: ${origin}`);
        }
        if (!(["http:", "https:"].includes(parsed.protocol)) || parsed.origin !== origin || parsed.username || parsed.password) {
            throw new Error(`WebSocket allowed origins must be exact HTTP(S) origins without paths: ${origin}`);
        }
        if (isProduction && isLoopbackOrigin(origin)) {
            throw new Error("Localhost WebSocket origins are only allowed outside production.");
        }
        return origin;
    });

    if (isProduction && validated.length === 0) {
        throw new Error("WEBSOCKET_ALLOWED_ORIGINS (or CORS_ORIGINS) must configure production WebSocket origins.");
    }
    return [...new Set([...validated, ...(isProduction ? [] : DEVELOPMENT_ORIGINS)])];
}

export function parseAllowOriginlessClients(
    value = process.env.WEBSOCKET_ALLOW_ORIGINLESS_CLIENTS,
): boolean {
    if (value === undefined || value.trim() === "" || value.toLowerCase() === "false") return false;
    if (value.toLowerCase() === "true") return true;
    throw new Error("WEBSOCKET_ALLOW_ORIGINLESS_CLIENTS must be either true or false.");
}

function parseReservation(req: IncomingMessage): { roomId: string; sessionId: string; reconnectionToken: string | null } | null {
    try {
        const url = new URL(req.url || "/", "http://colyseus.local");
        const match = url.pathname.match(/\/[a-zA-Z0-9_-]+\/([a-zA-Z0-9_-]+)$/);
        const sessionId = url.searchParams.get("sessionId");
        if (!match?.[1] || !sessionId) return null;
        return {
            roomId: match[1],
            sessionId,
            reconnectionToken: url.searchParams.get("reconnectionToken"),
        };
    } catch {
        return null;
    }
}

async function isFirebaseAuthenticatedReservation(
    req: IncomingMessage,
    getRoomById: (roomId: string) => ReservedRoom | undefined,
    verifyToken: typeof AuthManager.verifyToken,
): Promise<boolean> {
    const reservation = parseReservation(req);
    if (!reservation) return false;

    const room = getRoomById(reservation.roomId);
    if (!room?.hasReservedSeat?.(reservation.sessionId, reservation.reconnectionToken)) return false;

    const seat = room.reservedSeats?.[reservation.sessionId];
    if (!seat || seat[2] === true) return false;

    // A valid reconnection token is a one-session bearer credential issued only
    // after GameRoom.onJoin has accepted the Firebase identity.
    if (seat[3] === true) {
        return Boolean(
            reservation.reconnectionToken &&
            room._reconnections?.[reservation.reconnectionToken]?.[0] === reservation.sessionId,
        );
    }

    const token = seat[0]?.token;
    if (typeof token !== "string" || token.length === 0) return false;
    const user = await verifyToken(token);
    return Boolean(user?.uid);
}

export function createWebSocketVerifyClient(options: {
    allowedOrigins: string[];
    allowOriginlessClients: boolean;
    getRoomById?: (roomId: string) => ReservedRoom | undefined;
    verifyToken?: typeof AuthManager.verifyToken;
}) {
    const getRoomById = options.getRoomById ?? (roomId => matchMaker.getRoomById(roomId) as unknown as ReservedRoom | undefined);
    const verifyToken = options.verifyToken ?? AuthManager.verifyToken;

    return (info: VerifyClientInfo, callback: VerifyClientCallback): void => {
        const origin = info.req.headers.origin;
        if (typeof origin === "string" && origin.length > 0) {
            if (options.allowedOrigins.includes(origin)) {
                // Origin is a browser boundary only. GameRoom continues to require Firebase auth in onJoin.
                callback(true);
            } else {
                callback(false, 403, "Origin not allowed");
            }
            return;
        }

        if (!options.allowOriginlessClients) {
            callback(false, 403, "Origin required");
            return;
        }

        void isFirebaseAuthenticatedReservation(info.req, getRoomById, verifyToken)
            .then(authenticated => callback(
                authenticated,
                authenticated ? undefined : 401,
                authenticated ? undefined : "Authenticated native client required",
            ))
            .catch(() => callback(false, 401, "Authenticated native client required"));
    };
}
