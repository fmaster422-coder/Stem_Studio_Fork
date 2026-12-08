import mongoose from "mongoose";
import dotenv from "dotenv";

dotenv.config();

const mongoUri = process.env.MONGO_CONNECTION ?? "mongodb://127.0.0.1:27017";
const dbName = process.env.MONGO_DB ?? "test";

export function resolveMongoConnection(environment: NodeJS.ProcessEnv = process.env): string {
  const uri = environment.MONGO_CONNECTION?.trim();
  if (environment.NODE_ENV === "production") {
    if (!uri) {
      throw new Error("MONGO_CONNECTION is required in production.");
    }
    let hostname: string;
    try {
      const parsed = new URL(uri);
      if (parsed.protocol !== "mongodb:" && parsed.protocol !== "mongodb+srv:") {
        throw new Error("Unsupported MongoDB URI protocol.");
      }
      hostname = parsed.hostname.toLowerCase();
    } catch {
      throw new Error("MONGO_CONNECTION must be a valid MongoDB URI in production.");
    }
    if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]") {
      throw new Error("MONGO_CONNECTION must not point to a local MongoDB instance in production.");
    }
  }
  return uri || mongoUri;
}

export const connectMongo = async () => {
  try {
    await mongoose.connect(resolveMongoConnection(), {
      dbName
    });
    console.log("MongoDB connected");
  } catch (err) {
    console.error("MongoDB connection error:", err);
    process.exit(1);
  }
};
