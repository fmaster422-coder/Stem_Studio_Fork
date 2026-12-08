import axios from "axios";
import * as fs from "fs";
import * as path from "path";

export type DecodedIdToken = { uid: string; email?: string; [k: string]: unknown };
type UserRecord = { uid: string; email?: string; [k: string]: unknown };

type FirebaseAdmin = Pick<typeof import("firebase-admin"), "getApps" | "initializeApp" | "cert">
  & Pick<typeof import("firebase-admin/auth"), "getAuth">;

class FirebaseService {
  private admin: FirebaseAdmin | null = null;
  private initialized = false;

  async initialize(): Promise<void> {
    if (this.initialized) return;

    const firebaseConfigPath = process.env.FIREBASE_CONFIG_PATH;
    if (!firebaseConfigPath) {
            throw new Error('FIREBASE_CONFIG_PATH is required; multiplayer authentication cannot be disabled.');
    }

    let admin: FirebaseAdmin;
    try {
      const [adminApp, adminAuth] = await Promise.all([
        import("firebase-admin"),
        import("firebase-admin/auth"),
      ]);
      admin = { ...adminApp, ...adminAuth };
    } catch {
      throw new Error('firebase-admin is required to verify multiplayer Firebase tokens.');
    }

    try {
      if (admin.getApps().length > 0) {
        this.admin = admin;
        this.initialized = true;
        return;
      }
      const serviceAccountPath = path.join(process.cwd(), firebaseConfigPath);
      if (!fs.existsSync(serviceAccountPath)) {
        throw new Error(`Firebase service account file not found at ${serviceAccountPath}`);
      }
      const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
      admin.initializeApp({ credential: admin.cert(serviceAccount) });
      this.admin = admin;
      this.initialized = true;
      console.log('Firebase Admin SDK initialized successfully');
    } catch (error) {
      console.error('Failed to initialize Firebase Admin SDK', { errorType: error instanceof Error ? error.name : 'UnknownError' });
      throw error;
    }
  }

  async verifyIdToken(idToken: string): Promise<DecodedIdToken | null> {
    if (!this.initialized || !this.admin) return null;
    try {
      return await this.admin.getAuth().verifyIdToken(idToken) as DecodedIdToken;
    } catch (error) {
      console.error('Firebase token verification failed', {
        errorType: error instanceof Error ? error.name : 'UnknownError',
        code: typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined,
      });
      return null;
    }
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    if (!this.initialized || !this.admin) return null;
    try {
      return await this.admin.getAuth().getUserByEmail(email) as unknown as UserRecord;
    } catch (error) {
      console.error('Failed to get user by email:', error);
      return null;
    }
  }

  async getUserByUid(uid: string): Promise<UserRecord | null> {
    if (!this.initialized || !this.admin) return null;
    try {
      return await this.admin.getAuth().getUser(uid) as unknown as UserRecord;
    } catch (error) {
      console.error('Failed to get user by UID:', error);
      return null;
    }
  }

  async createCustomToken(uid: string): Promise<string | null> {
    if (!this.initialized || !this.admin) {
      console.error('Cannot create custom token: Firebase not initialized');
      return null;
    }
    try {
      return await this.admin.getAuth().createCustomToken(uid);
    } catch (error) {
      console.error('Failed to create custom token', { errorType: error instanceof Error ? error.name : 'UnknownError' });
      return null;
    }
  }

  async signInWithCustomToken(customToken: string): Promise<string | null> {
    const apiKey = process.env.FIREBASE_WEB_API_KEY;
    if (!apiKey) {
      console.error('Cannot exchange custom token: FIREBASE_WEB_API_KEY not set');
      return null;
    }
    try {
      const response = await axios.post(
        `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${apiKey}`,
        { token: customToken, returnSecureToken: true },
        { timeout: 10000 }
      );
      return response.data.idToken as string;
    } catch (error) {
      console.error('Failed to exchange custom token for ID token', { errorType: error instanceof Error ? error.name : 'UnknownError' });
      return null;
    }
  }

  isInitialized(): boolean {
    return this.initialized;
  }
}

export const firebaseService = new FirebaseService();
