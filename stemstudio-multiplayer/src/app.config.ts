import { monitor } from "@colyseus/monitor";
import { Server } from "@colyseus/core";
import { firebaseService } from "./firebase/firebase.service.js";
import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import ServerConfig from "./ServerConfig.js";
import GameRegistration from "./GameRegistration.js";
import MatchMaker from "./rooms/MatchMaker.js";
import PrivateMatchMaker from "./rooms/PrivateMatchMaker.js";
import { PrivateRoomController } from "./controllers/PrivateRoomController.js";
import console from "node:console";
import PasswordProtection from "./utils/PasswordProtection.js";
import mongoose from "mongoose";

export const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD?.trim();
export const parseAllowedOrigins = (value = process.env.CORS_ORIGINS, isProduction = process.env.NODE_ENV === 'production'): string[] => {
    const configured = (value || '').split(',').map(origin => origin.trim()).filter(Boolean);
    if (configured.length === 0 && isProduction) {
        throw new Error('CORS_ORIGINS must contain the allowed Stem Studio origins in production.');
    }
    return configured.length ? configured : ['http://localhost:3000', 'http://localhost:8080', 'http://127.0.0.1:3000'];
};

export const isReady = (mongoReady: boolean, firebaseReady: boolean, serverReady: boolean): boolean =>
    mongoReady && firebaseReady && serverReady;

export const createReadinessHandler = (check: () => boolean) => (_req: Request, res: Response): void => {
    const ready = check();
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', timestamp: new Date().toISOString() });
};

export const createCorsMiddleware = (allowedOrigins: string[]) => cors({
    origin(origin, callback) {
        if (!origin || allowedOrigins.includes(origin)) callback(null, true);
        else callback(new Error('CORS origin denied'));
    },
    credentials: false,
});

let gameServerInstance: any = null;
let gameServerListening = false;
let gameRegistration: GameRegistration | null = null;
let privateRoomController: PrivateRoomController | null = null;

export const catchAllErrors = (err: Error, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const status = err.message === 'CORS origin denied' ? 403 : 500;
    console.error(`API error: ${req.method} ${typeof req.route?.path === 'string' ? req.route.path : 'unmatched route'}`);
    res.status(status).json({
        message: status === 403 ? 'Origin not allowed' : 'Internal server error'
    });
};

export const initColyseus = async () => {
    console.info("Initializing express");
    await firebaseService.initialize();
    if (mongoose.connection.readyState !== 1) {
        throw new Error('MongoDB must be connected before starting the multiplayer server.');
    }
    const allowedOrigins = parseAllowedOrigins();
    const app = express();
    // Render terminates TLS in front of this single-instance service. Trust one
    // proxy hop in production so req.ip is the client address for abuse limits.
    app.set('trust proxy', process.env.NODE_ENV === 'production' ? 1 : false);

    const transport = ServerConfig.getTransport(app);
    const gameServerOptions = ServerConfig.getServerConfig(transport);

    MatchMaker.init(gameServerOptions.redisClient ?? null);
    PrivateMatchMaker.init(gameServerOptions.redisClient ?? null);

    gameServerInstance = new Server(gameServerOptions);
    ServerConfig.setTerminationHandlers(gameServerInstance);

    //init matchmaker
    MatchMaker.init(gameServerOptions.redisClient ?? null);

    //start room registration
    gameRegistration = new GameRegistration(gameServerInstance);
    privateRoomController = new PrivateRoomController();

    // Make checkAndRegisterScene function available globally for room creation
    //(gameServerInstance as any).checkAndRegisterScene = checkAndRegisterScene.bind(null, gameServerInstance);

    // Optional: Still load existing multiplayer scenes on startup (more efficient than interval)
    gameRegistration.startPeriodicCheck();

    // Default middlewares
    app.use(createCorsMiddleware(allowedOrigins));
    app.use(express.json());

    // Disable cache middleware
    const disableCacheMiddleware = (req: Request, res: Response, next: NextFunction) => {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0'); // Expire immediately
        next();
    };
    app.use(disableCacheMiddleware);
    app.disable('etag');

    // Colyseus monitor for debugging
    app.use("/colyseus", PasswordProtection.createBasicPasswordProtectionMiddleware(ADMIN_PASSWORD), monitor());

    // Regular matchmaking routes
    app.use('/mp/api/match/scenes', MatchMaker.getRouter());

    // Private room routes
    app.use('/mp/api/private-rooms', privateRoomController.getRouter());
    app.use('/mp/api/private-match', PrivateMatchMaker.getRouter());

    app.get('/health', (req: Request, res: Response) => {
        res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
    });

    app.get('/ready', createReadinessHandler(() =>
        isReady(mongoose.connection.readyState === 1, firebaseService.isInitialized(), gameServerListening)
    ));

    //must be the last middleware
    app.use(catchAllErrors);

    await gameServerInstance.listen(parseInt(process.env.PORT ?? "2567"));
    gameServerListening = true;
};
