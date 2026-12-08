import type { NextFunction, Request, Response } from "express";
import AuthManager from "./AuthManager.js";
import type { DecodedIdToken } from "../firebase/firebase.service.js";

declare global {
    namespace Express {
        interface Locals {
            firebaseUser?: DecodedIdToken;
            firebaseToken?: string;
        }
    }
}

export async function requireFirebaseAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
    const authorization = req.header("authorization") || "";
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (!match) {
        res.status(401).json({ message: "Firebase bearer token required" });
        return;
    }

    try {
        const user = await AuthManager.verifyToken(match[1]);
        if (!user?.uid) {
            res.status(401).json({ message: "Invalid Firebase token" });
            return;
        }
        res.locals.firebaseUser = user;
        res.locals.firebaseToken = match[1];
        next();
    } catch (error) {
        next(error);
    }
}

export async function requireSceneAccess(req: Request, res: Response, next: NextFunction): Promise<void> {
    const user = res.locals.firebaseUser;
    const sceneId = req.params.sceneId || req.body?.sceneId;
    if (!user || !sceneId) {
        res.status(400).json({ message: "Scene ID is required" });
        return;
    }
    try {
        if (!(await AuthManager.canAccessScene(sceneId, user))) {
            res.status(403).json({ message: "You do not have access to this scene" });
            return;
        }
        next();
    } catch (error) {
        next(error);
    }
}
