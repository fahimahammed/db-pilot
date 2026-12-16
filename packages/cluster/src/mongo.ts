import { X509Certificate } from 'node:crypto';
import { connect as connectTls } from 'node:tls';
import { ConnectionLostError } from '@dbpilot/core';
import { type Document, MongoClient, MongoNetworkError, MongoServerError, MongoServerSelectionError } from 'mongodb';

export interface MongoLogin {
  username: string;
  password: string;
}
export interface Mongo {
  /** Always an object, never text, so input cannot become a command. */
  command(database: string, command: Document): Promise<Document>;
  /** The certificate that the server really shows, as PEM. */
  shownCertificate(): Promise<string>;
  close(): Promise<void>;
}
export type ConnectMongo = (t: { port: number; ca: string; login: MongoLogin | null }) => Promise<Mongo>;

export class LoginRefusedError extends Error {
  override name = 'LoginRefusedError';
}

const AUTHENTICATION_FAILED = 18;
const TIMEOUT_MS = 15_000;
const COMMAND_TIMEOUT_MS = 60_000;

/** `port` is the local end of an SSH tunnel. The certificate of every member is valid for 127.0.0.1. */
export const connectMongo: ConnectMongo = async ({ port, ca, login }) => {
  const client = new MongoClient(`mongodb://127.0.0.1:${port}/`, {
    directConnection: true, tls: true, ca, appName: 'dbpilot', maxPoolSize: 1, monitorCommands: false,
    serverSelectionTimeoutMS: TIMEOUT_MS, connectTimeoutMS: TIMEOUT_MS, socketTimeoutMS: COMMAND_TIMEOUT_MS,
    ...(login && { auth: login, authSource: 'admin', authMechanism: 'SCRAM-SHA-256' as const }),
  });
  try {
    await client.connect();
  } catch (error) {
    await client.close();
    throw translate(error);
  }
  return {
    command: async (database, command) => {
      try {
        return await client.db(database).command(command);
      } catch (error) {
        throw translate(error);
      }
    },
    shownCertificate: () => shownCertificate(port, ca),
    close: () => client.close(),
  };
};

function translate(error: unknown): unknown {
  if (error instanceof MongoServerError && error.code === AUTHENTICATION_FAILED) {
    return new LoginRefusedError('MongoDB refused the login', { cause: error });
  }
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError) {
    return new ConnectionLostError(`MongoDB does not answer: ${error.message}`, { cause: error });
  }
  return error;
}

function shownCertificate(port: number, ca: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = (why: string) => reject(new ConnectionLostError(`MongoDB does not answer: ${why}`));
    const socket = connectTls({ host: '127.0.0.1', port, ca, timeout: TIMEOUT_MS }, () => {
      resolve(new X509Certificate(socket.getPeerCertificate().raw).toString());
      socket.destroy();
    });
    socket.on('timeout', () => {
      socket.destroy();
      fail('timed out');
    });
    socket.on('error', (error) => fail(error.message));
  });
}

/** An error that MongoDB itself returned, by the name of its code. */
export const isMongoError = (error: unknown, ...names: string[]): boolean =>
  error instanceof Error && names.includes(String((error as { codeName?: unknown }).codeName));
