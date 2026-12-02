import { MongoClient } from 'mongodb';
import type { Collection } from 'mongodb';
import type {
  AccessToken, Category, ChatMessage, Conversation, KnowledgeBase,
  KnowledgeDocument, Provider, Settings, ModelSelection, AppearancePreferences,
} from '../shared/types.ts';
import { config } from './config.ts';

export type AccountRecord = { _id: string; email: string; name: string; avatarData?: string | null; appearance?: AppearancePreferences; authVersion?: number; activeLoginId?: string | null; passwordHash: string; settings: Settings; createdAt: string };
export type ProviderRecord = Omit<Provider, 'id' | 'hasKey'> & { _id: string; ownerId: string; keyEncrypted: string };
export type KnowledgeRebuildIntent = { runId: string; selection: ModelSelection; fingerprint: string; dimensions?: number; createdAt: string };
export type KnowledgeBaseRecord = Omit<KnowledgeBase, 'id' | 'documentCount' | 'readyDocumentCount' | 'processingDocumentCount' | 'reprocessingDocumentCount' | 'failedDocumentCount' | 'unclassifiedDocumentCount' | 'avatarUrl'> & { _id: string; ownerId: string; avatarData?: string | null; dimensions?: number; rebuildIntent?: KnowledgeRebuildIntent; updatedAt: string };
export type CategoryRecord = Omit<Category, 'id'> & { _id: string; ownerId: string };
export type IndexTask = {
  runId: string; phase: 'parse' | 'structure' | 'embed' | 'publish'; state: 'queued' | 'running';
  attempt: number; retryAt: string; createdAt: string; leaseOwner?: string; leaseUntil?: string;
  pendingRevision?: string; fingerprint?: string; embeddingOffset?: number; dimensions?: number;
  intermediateBytes?: number; publishOffset?: number; preserveReady: boolean;
};
export type IngestionFailure = { code: string; phase: IndexTask['phase']; attempt: number; at: string };
export type DocumentRecord = Omit<KnowledgeDocument, 'id'> & { _id: string; ownerId: string; filePath: string; artifactPath?: string; indexingRunId?: string; deleteRequested?: boolean; indexTask?: IndexTask; sourceHash?: string; uploadId?: string; lastIngestionError?: IngestionFailure };
export type ConversationRecord = Omit<Conversation, 'id' | 'messages'> & { _id: string; ownerId: string; messages: ChatMessage[]; generating?: string };
export type TokenRecord = Omit<AccessToken, 'id' | 'token'> & { _id: string; ownerId: string; hash: string };
export type SessionRecord = { _id: string; ownerId: string; authVersion?: number; loginId?: string; expiresAt: Date };
export type Collections = {
  users: Collection<AccountRecord>;
  providers: Collection<ProviderRecord>;
  knowledgeBases: Collection<KnowledgeBaseRecord>;
  categories: Collection<CategoryRecord>;
  documents: Collection<DocumentRecord>;
  conversations: Collection<ConversationRecord>;
  tokens: Collection<TokenRecord>;
  sessions: Collection<SessionRecord>;
};

export const mongo = new MongoClient(config.mongoUrl, { serverSelectionTimeoutMS: 8000 });
export const database = mongo.db(config.databaseName);
export const collections: Collections = {
  users: database.collection<AccountRecord>('users'),
  providers: database.collection<ProviderRecord>('providers'),
  knowledgeBases: database.collection<KnowledgeBaseRecord>('knowledgeBases'),
  categories: database.collection<CategoryRecord>('categories'),
  documents: database.collection<DocumentRecord>('documents'),
  conversations: database.collection<ConversationRecord>('conversations'),
  tokens: database.collection<TokenRecord>('tokens'),
  sessions: database.collection<SessionRecord>('sessions'),
};

export async function connectDatabase(): Promise<void> {
  await mongo.connect();
  await Promise.all([
    collections.users.createIndex({ email: 1 }, { unique: true }),
    collections.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    collections.sessions.createIndex({ ownerId: 1, loginId: 1, authVersion: 1, expiresAt: 1 }),
    collections.providers.createIndex({ ownerId: 1, updatedAt: -1 }),
    collections.knowledgeBases.createIndex({ ownerId: 1, createdAt: -1 }),
    collections.documents.createIndex({ ownerId: 1, knowledgeBaseId: 1, status: 1 }),
    collections.documents.createIndex({ ownerId: 1, knowledgeBaseId: 1, status: 1, categoryId: 1 }),
    collections.documents.createIndex({ 'indexTask.state': 1, 'indexTask.phase': 1, 'indexTask.retryAt': 1, createdAt: 1 }),
    collections.documents.createIndex({ 'indexTask.leaseUntil': 1 }),
    collections.documents.createIndex({ ownerId: 1, knowledgeBaseId: 1, uploadId: 1 }, { unique: true, partialFilterExpression: { uploadId: { $type: 'string' } } }),
    collections.categories.createIndex({ ownerId: 1, knowledgeBaseId: 1, parentId: 1 }),
    collections.tokens.createIndex({ hash: 1 }, { unique: true }),
    collections.conversations.createIndex({ ownerId: 1, updatedAt: -1 }),
  ]);
}
