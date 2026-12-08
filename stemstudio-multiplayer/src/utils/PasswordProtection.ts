import { NextFunction, Request, Response } from "express";
import basicAuth from "express-basic-auth";

export default class PasswordProtection {

    public static createBasicPasswordProtectionMiddleware(password?: string) {
        if (!password?.trim()) {
            return (_req: Request, res: Response) => {
                res.status(404).end();
            };
        }
        return basicAuth({
            users: {
                "admin": password,
            },
            challenge: true,
        });
    }
}
