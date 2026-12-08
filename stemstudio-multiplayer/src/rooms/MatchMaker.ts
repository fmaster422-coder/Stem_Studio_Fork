import type Redis from "ioredis";
import type { Cluster } from "ioredis";
import express from "express";
import console from "node:console";
import type { RoomListingData } from "@colyseus/core/build/matchmaker/driver/index.js";
import type { RoomCreateOptions } from "./GameRoom.js";
import { matchMaker } from "@colyseus/core";
import PrivateMatchMaker from "./PrivateMatchMaker.js";
import AuthManager from "../auth/AuthManager.js";
import { requireFirebaseAuth } from "../auth/requireFirebaseAuth.js";
import { PrivateRoom } from "../models/PrivateRoom.js";
import { requireInviteLookupRateLimit } from "../utils/InviteLookupRateLimit.js";

export const clampRoomCapacity = (requested: unknown): number => {
    const capacity = Number(requested);
    return Number.isFinite(capacity) && capacity > 0
        ? Math.max(2, Math.min(GameRoomCapacity, Math.floor(capacity)))
        : GameRoomCapacity;
};
const GameRoomCapacity = 5;

type RoomInfo = {
    roomId: string;
    sceneId: string;
    inviteCode: string;
    isPrivate: boolean;
    isRunning: boolean;
    clientCount: number;
    name?: string;
    ownerId?: string;
}

export default class MatchMaker {

    public static init(redisClient: Redis | Cluster | null) {
        MatchMaker.instance = new MatchMaker(redisClient);
    }

    public static getRouter(): express.Router {
        const router = express.Router();
        router.use(requireFirebaseAuth);

        router.get("/:sceneId/:inviteCode", requireInviteLookupRateLimit, async (req: express.Request, res: express.Response, next) => {
          try {
            const sceneId = req.params.sceneId;
            const inviteCode = req.params.inviteCode;
            let roomInfo: RoomInfo | null = null;

            const runningRoom = await MatchMaker.instance.getRoomByInviteCode(sceneId, inviteCode);
            if (runningRoom) {
                roomInfo = {
                    roomId: runningRoom.roomId,
                    sceneId: sceneId,
                    inviteCode: inviteCode,
                    isPrivate: runningRoom.metadata ? runningRoom.metadata.isPrivate : false,
                    isRunning: true,
                    clientCount: runningRoom.clients,
                    name: runningRoom.metadata ? runningRoom.metadata.name : undefined,
                    ownerId: runningRoom.metadata ? runningRoom.metadata.ownerId : undefined
                } as RoomInfo;
            }

            if (!runningRoom) {
                //find a private room with this inviteCode
                const privateRoom = await PrivateMatchMaker.getInstance().getRoomInfo(inviteCode);
                if (privateRoom) {
                    roomInfo = {
                        roomId: privateRoom.roomId,
                        sceneId: sceneId,
                        inviteCode: inviteCode,
                        isPrivate: true,
                        isRunning: false,
                        clientCount: 0,
                        name: privateRoom.name,
                        ownerId: privateRoom.ownerId
                    } as RoomInfo;
                }
            }

            if (!roomInfo) {
                res.status(400).send({ message: "Room not found" });
                return;
            }

            const user = res.locals.firebaseUser!;
            if (!(await AuthManager.canJoinRoom(sceneId, user, roomInfo.isPrivate, inviteCode))) {
                res.status(403).json({ message: "You do not have access to this room" });
                return;
            }

            res.status(200).json(roomInfo);
          } catch (error) { next(error); }
        });


        router.post('/:sceneId', (req, res, next) => req.body?.code ? requireInviteLookupRateLimit(req, res, next) : next(), async (req, res, next) => {
            try {
                if (!MatchMaker.instance) {
                    throw new Error("MatchMaker is not initialized");
                }
                const sceneId = req.params.sceneId;
                const inviteCode = typeof req.body?.code === 'string' ? req.body.code : undefined;
                const requestedOptions = req.body?.options as Partial<RoomCreateOptions> | undefined;
                if (!requestedOptions || !requestedOptions.user) {
                    res.status(400).json({ message: "Room options and user profile are required" });
                    return;
                }
                const user = res.locals.firebaseUser!;
                const roomCreateOptions = {
                    ...requestedOptions,
                    maxClients: clampRoomCapacity(requestedOptions.maxClients),
                    token: res.locals.firebaseToken!,
                    isAuthRequired: true,
                    isPrivate: false,
                    user: { ...requestedOptions.user, id: user.uid, email: user.email || "" },
                } as RoomCreateOptions;
                //join by invite code
                if (inviteCode) {
                    const privateRoom = await PrivateRoom.findOne({
                        inviteCode,
                        sceneId,
                        isActive: true,
                        expiresAt: { $gt: new Date() },
                    });
                    if (!privateRoom && !(await AuthManager.canAccessScene(sceneId, user))) {
                        res.status(403).json({ message: "You do not have access to this scene or room" });
                        return;
                    }
                    if (privateRoom) {
                        roomCreateOptions.isPrivate = true;
                        roomCreateOptions.name = privateRoom.name;
                        roomCreateOptions.ownerId = privateRoom.ownerId;
                        roomCreateOptions.inviteCode = inviteCode;
                        roomCreateOptions.maxClients = Math.min(privateRoom.maxPlayers, GameRoomCapacity);
                    }
                    if (privateRoom && !await AuthManager.canJoinRoom(sceneId, user, true, inviteCode)) {
                        res.status(403).json({ message: "You do not have access to this scene or room" });
                        return;
                    }
                    const room = privateRoom ? await MatchMaker.instance.getRoomByInviteCode(sceneId, inviteCode) : null;
                    let roomId = room ? room.roomId : null;
                    if (!roomId) {
                        if (privateRoom) {
                            const existingPrivateRooms = (await matchMaker.query({ name: sceneId }))
                                .filter(listing => listing.metadata?.isPrivate === true && listing.metadata?.inviteCode === inviteCode);
                            if (existingPrivateRooms.some(listing => listing.clients >= listing.maxClients)) {
                                res.status(409).json({ message: "Private room is full" });
                                return;
                            }
                            const reservation = await matchMaker.create(sceneId, roomCreateOptions);
                            roomId = reservation.room.roomId;
                        }
                    }
                    if (roomId) {
                        res.status(200).json({
                            roomId: roomId
                        });
                    } else {
                        res.status(400).json({
                            message: "Room not found",
                            error: "Invitation could not be resolved"
                        });
                    }
                } else {
                    if (!(await AuthManager.canAccessScene(sceneId, user))) {
                        res.status(403).json({ message: "You do not have access to this scene" });
                        return;
                    }
                    //default option - find or create room to join
                    MatchMaker.instance.createRoomIfNeeded(sceneId, roomCreateOptions).then(roomId => {
                        res.status(200).json({
                            roomId: roomId,
                            message: inviteCode ? "Room with invite code not found or is full" : ""
                        });
                    }).catch(err => {
                        res.status(500).json({
                            message: "Failed to pick or create the room"
                        });
                    });
                }
            } catch (err) {
                next(err);
            }
        });

        return router;
    }

    //////////// private stuff /////////

    private static instance: MatchMaker | null = null;

    private constructor(
        private redisInstance: Cluster | Redis
    ) {}

    /**
     * Find room by invite code across all registered room types
     */
    private async getRoomByInviteCode(sceneId: string, inviteCode: string): Promise<RoomListingData | null> {
        try {
            console.log("Searching for a private room by invite code");

            const rooms = await matchMaker.query({
                name: sceneId
            });

            console.log(`Queried ${rooms.length} rooms for scene ${sceneId}`);

            for (const room of rooms) {
                if (room.name === sceneId && room.metadata?.isPrivate === true && room.metadata.inviteCode === inviteCode && room.clients < room.maxClients) {
                    console.log(`Found private room ${room.roomId}`);
                    return room;
                }
            }

            console.log("No matching private room found");
            return null;
        } catch (error) {
            console.error("Error finding private room", { errorType: error instanceof Error ? error.name : 'UnknownError' });
            return null;
        }
    }

    private lockKeyForRoom(roomId: string) {
        const lockKey = `lock:${roomId}`;
        return lockKey;
    }

    private async lockRedis(roomId: string): Promise<void> {
        const lockKey = this.lockKeyForRoom(roomId);
        const lockTimeout = 5000; // milliseconds
        // Attempt to acquire a lock using Redis' SET with NX flag.
        const lockAcquired = await this.redisInstance?.set(lockKey, 'locked', 'PX', lockTimeout, 'NX');
        if (!lockAcquired) {
            // If we didn’t get the lock, wait a bit and retry.
            await new Promise((resolve) => setTimeout(resolve, 100));
            return this.lockRedis(roomId);
        }
    }

    private async unlockRedis(roomId: string): Promise<void> {
        const lockKey = this.lockKeyForRoom(roomId);
        // Release the lock.
        await this.redisInstance?.del(lockKey);
    }

    private static pickBestRoom(roomsWithSpace: RoomListingData[]): RoomListingData | undefined {
        // we peek room with 50% of the max clients first

        //sorted desc
        const halfEmpty = roomsWithSpace.filter(room => room.clients <= Math.ceil(room.maxClients / 2)).sort((a, b) => b.clients - a.clients);
        //sorted asc
        const halfFull = roomsWithSpace.filter(room => room.clients > Math.ceil(room.maxClients / 2)).sort((a, b) => a.clients - b.clients);

        if (halfEmpty.length > 0) {
            return halfEmpty[0];
        } else if (halfFull.length > 0) {
            return halfFull[0];
        } else {
            //impossible
            console.error("MP: impossible error in getBestRoomToJoin");
            return undefined;
        }
    }

    private async createRoomIfNeeded(sceneId: string, roomCreateOptions: RoomCreateOptions): Promise<string> {
        try {
            if (this.redisInstance) {
                await this.lockRedis(sceneId);
            }
            // Look for an existing room with a matching customId.
            const rooms = await matchMaker.query({
                name: sceneId
            });
            console.log(`Found ${rooms.length} rooms for scene ${sceneId}`);
            
            // For collaborative mode, only one room should exist
            if (roomCreateOptions.isCollaborative) {
                const existingCollaborativeRoom = rooms.find(room => !room.metadata?.isPrivate && room.metadata?.isCollaborative === true);
                if (existingCollaborativeRoom) {
                    console.log(`Collaborative room already exists for ${sceneId}: ${existingCollaborativeRoom.roomId}`);
                    return existingCollaborativeRoom.roomId;
                }
                // No collaborative room exists, create one
                console.log(`Creating new collaborative room for ${sceneId}`);
                const reservation = await matchMaker.create(sceneId, roomCreateOptions);
                return reservation.room.roomId;
            }
            
            // Non-collaborative mode: use existing logic
            const availableRooms = rooms.filter(room => room.name === sceneId && !room.metadata?.isPrivate && room.clients < room.maxClients);
            //if not rooms are available, create the new one
            if (availableRooms.length <= 0) {
                console.log(`No room found for ${sceneId}. Creating new room.`);
                const reservation =  await matchMaker.create(sceneId, roomCreateOptions);
                return reservation.room.roomId;
            }
            return MatchMaker.pickBestRoom(availableRooms)?.roomId;
        } catch (err) {
            console.error("Failed to create or select multiplayer room", { errorType: err instanceof Error ? err.name : 'UnknownError' });
            throw err;
        } finally {
            if (this.redisInstance) {
                await this.unlockRedis(sceneId);
            }
        }
    }
}


