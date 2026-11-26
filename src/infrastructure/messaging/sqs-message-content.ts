import { type MessageAttributeValue } from '@aws-sdk/client-sqs';

/*
 * SQS accepts only the XML 1.0 characters in message bodies and attribute values:
 * #x9 | #xA | #xD | #x20-#xD7FF | #xE000-#xFFFD | #x10000-#x10FFFF. A message that
 * breaks the rule is refused on every attempt, so whatever this service sends is
 * built with the helpers below. Free text may reach them: the correlation id of a
 * queue message, for instance, is only limited in length.
 */

/** A character SQS refuses; lone surrogates included (matched as code points). */
const REFUSED_CHARACTERS = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu;
/** Refused characters that JSON.stringify leaves unescaped (it escapes the others). */
const UNESCAPED_REFUSED_CHARACTERS = /[\u{FFFE}\u{FFFF}]/gu;
const BACKSLASH = '\\';

/** String attribute; refused characters become `?` (metadata only: bodies stay exact). */
export function stringAttribute(value: string): MessageAttributeValue {
  return { DataType: 'String', StringValue: value.replace(REFUSED_CHARACTERS, '?') };
}

export function numberAttribute(value: number): MessageAttributeValue {
  return { DataType: 'Number', StringValue: String(value) };
}

/**
 * JSON text SQS accepts as a message body and that parses back to exactly `value`:
 * the characters JSON.stringify does not escape but SQS refuses are written as
 * `\u` escapes.
 */
export function jsonMessageBody(value: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(value).replace(
    UNESCAPED_REFUSED_CHARACTERS,
    (character) => `${BACKSLASH}u${character.charCodeAt(0).toString(16)}`,
  );
}
