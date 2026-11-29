// UUIDv7 ids. The generator lives in @supershop/shared because clients create document ids too
// (idempotent creates, offline documents); the API uses the same one.
export { isUuidV7, uuidv7 as newId, uuidv7Timestamp } from "@supershop/shared";
