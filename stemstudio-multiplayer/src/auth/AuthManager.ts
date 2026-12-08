import { firebaseService, type DecodedIdToken } from "../firebase/firebase.service.js";
import { Scene } from "../models/Scene.js";
import { Types } from "mongoose";
import { GameRoomState } from "../rooms/schema/GameRoomState.js";
import { PrivateRoom } from "../models/PrivateRoom.js";

export default class AuthManager {
    /** Firebase identity is mandatory for every network room, regardless of client options. */
    public static async verifyToken(token: string | undefined): Promise<DecodedIdToken | null> {
        if (!token) {
            console.error("Authentication token is required.");
            return null;
        }
        return firebaseService.verifyIdToken(token);
    }

    public static async canAccessScene(sceneId: string, user: DecodedIdToken): Promise<boolean> {
        try {
            const roles = Array.isArray(user.roles) ? user.roles : [];
            if (user.admin === true || user.isAdmin === true || user.role === 'admin' || roles.includes('admin')) {
                return true;
            }
            if (!Types.ObjectId.isValid(sceneId)) return false;
            const scene = await Scene.findOne({ ID: new Types.ObjectId(sceneId) }).lean();
            if (!scene) return false;
            const record = scene as typeof scene & { IsPublic?: boolean };
            return record.UserID === user.uid ||
                (Boolean(user.email) && (record.Collaborators || []).includes(user.email!)) ||
                record.IsPublic === true;
        } catch (error) {
            console.error("Scene access check failed:", error);
            return false;
        }
    }

    public static async canJoinRoom(
        sceneId: string,
        user: DecodedIdToken,
        isPrivate: boolean,
        inviteCode?: string
    ): Promise<boolean> {
        if (!isPrivate) return this.canAccessScene(sceneId, user);
        if (!inviteCode || !Types.ObjectId.isValid(sceneId)) return false;
        const privateRoom = await PrivateRoom.findOne({
            inviteCode,
            sceneId: new Types.ObjectId(sceneId),
            isActive: true,
            expiresAt: { $gt: new Date() },
        }).lean();
        return Boolean(privateRoom);
    }

    public static async verifyUser(
        room: { roomName: string; isPrivate?: boolean; state: GameRoomState },
        token: string | undefined
    ): Promise<boolean> {
        const user = await this.verifyToken(token);
        if (!user) return false;
        return this.canJoinRoom(room.roomName, user, Boolean(room.isPrivate), room.state?.inviteCode);
    }
}
