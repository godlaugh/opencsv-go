//go:build xlsxnativebench

#include "bridge.h"
#include <libxml/xmlreader.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define VALUE_LIMIT (1024 * 1024)
typedef struct { char *data; size_t length, capacity; } text_buffer;
struct opencsv_native_reader {
    xmlTextReaderPtr xml;
    uintptr_t input;
    int shared_strings, failed, has_style;
    char error[256];
    text_buffer reference, cell_type, style, raw, inline_text;
};

static pthread_once_t library_once = PTHREAD_ONCE_INIT;
static xmlParserInputPtr deny_external(const char *url, const char *id, xmlParserCtxtPtr context) {
    (void)url; (void)id; (void)context;
    return NULL;
}
static void initialize_library(void) {
    xmlInitParser();
    /* This process-global setting is restricted to the opt-in experiment. */
    xmlSetExternalEntityLoader(deny_external);
}
static int fail(opencsv_native_reader *reader, const char *message) {
    reader->failed = 1;
    if (!reader->error[0]) snprintf(reader->error, sizeof(reader->error), "%s", message);
    return -1;
}
static void parser_error(void *user, const char *message, xmlParserSeverities severity,
                         xmlTextReaderLocatorPtr locator) {
    (void)locator;
    if (severity == XML_PARSER_SEVERITY_ERROR || severity == XML_PARSER_SEVERITY_VALIDITY_ERROR)
        fail(user, message ? message : "invalid XML");
}
static int read_input(void *user, char *buffer, int length) {
    opencsv_native_reader *reader = user;
    return opencsv_native_read(reader->input, buffer, length);
}
static int append_text(opencsv_native_reader *reader, text_buffer *buffer, const char *data, size_t size) {
    if (size > VALUE_LIMIT || buffer->length > VALUE_LIMIT - size)
        return fail(reader, "native XLSX value exceeds decode budget");
    size_t required = buffer->length + size + 1;
    if (required > buffer->capacity) {
        size_t capacity = buffer->capacity ? buffer->capacity : 32;
        while (capacity < required && capacity <= (VALUE_LIMIT + 1) / 2) capacity *= 2;
        if (capacity < required) capacity = required;
        char *grown = realloc(buffer->data, capacity);
        if (!grown) return fail(reader, "native XLSX buffer allocation failed");
        buffer->data = grown; buffer->capacity = capacity;
    }
    if (size) memcpy(buffer->data + buffer->length, data, size);
    buffer->length += size; buffer->data[buffer->length] = 0;
    return 0;
}
static void reset_text(text_buffer *buffer) {
    buffer->length = 0;
    if (buffer->data) buffer->data[0] = 0;
}
static const char *text(const text_buffer *buffer) { return buffer->data ? buffer->data : ""; }
static int local_is(opencsv_native_reader *reader, const char *name) {
    const xmlChar *local = xmlTextReaderConstLocalName(reader->xml);
    return local && !strcmp((const char *)local, name);
}
static int next_node(opencsv_native_reader *reader) {
    int result = xmlTextReaderRead(reader->xml);
    if (result < 0 || reader->failed) return fail(reader, "invalid or truncated XML");
    if (result == 1) {
        int kind = xmlTextReaderNodeType(reader->xml);
        if (kind == XML_READER_TYPE_DOCUMENT_TYPE || kind == XML_READER_TYPE_ENTITY_REFERENCE)
            return fail(reader, "DTD and entity references are forbidden");
    }
    return result;
}
static int read_attributes(opencsv_native_reader *reader, int cell) {
    reset_text(&reader->reference); reset_text(&reader->cell_type); reset_text(&reader->style);
    reader->has_style = 0;
    int next = xmlTextReaderMoveToFirstAttribute(reader->xml);
    while (next == 1) {
        text_buffer *target = NULL;
        if (!xmlTextReaderIsNamespaceDecl(reader->xml)) {
            if (local_is(reader, "r")) target = &reader->reference;
            else if (cell && local_is(reader, "t")) target = &reader->cell_type;
            else if (cell && local_is(reader, "s")) { target = &reader->style; reader->has_style = 1; }
        }
        if (target) {
            const xmlChar *value = xmlTextReaderConstValue(reader->xml);
            reset_text(target);
            if (value && append_text(reader, target, (const char *)value, (size_t)xmlStrlen(value))) return -1;
        }
        next = xmlTextReaderMoveToNextAttribute(reader->xml);
    }
    if (next < 0 || xmlTextReaderMoveToElement(reader->xml) < 0) return fail(reader, "cannot read XML attributes");
    return 0;
}
static int is_text(int kind) {
    return kind == XML_READER_TYPE_TEXT || kind == XML_READER_TYPE_CDATA ||
           kind == XML_READER_TYPE_WHITESPACE || kind == XML_READER_TYPE_SIGNIFICANT_WHITESPACE;
}
static int read_value(opencsv_native_reader *reader, opencsv_native_record *record, int shared) {
    int depth = xmlTextReaderDepth(reader->xml), in_value = 0, in_text = 0, phonetic = 0;
    reset_text(&reader->raw); reset_text(&reader->inline_text);
    if (!shared && read_attributes(reader, 1)) return -1;
    if (!xmlTextReaderIsEmptyElement(reader->xml)) {
        for (;;) {
            int next = next_node(reader);
            if (next != 1) return fail(reader, "incomplete native XLSX value");
            int kind = xmlTextReaderNodeType(reader->xml);
            if (kind == XML_READER_TYPE_END_ELEMENT && xmlTextReaderDepth(reader->xml) == depth) break;
            if (kind == XML_READER_TYPE_ELEMENT) {
                int empty = xmlTextReaderIsEmptyElement(reader->xml);
                if (local_is(reader, shared ? "si" : "c")) return fail(reader, "nested native XLSX value");
                if (local_is(reader, "v")) { record->has_value = 1; in_value = !empty; }
                else if (local_is(reader, "t")) in_text = !phonetic && !empty;
                else if (local_is(reader, "rPh")) phonetic = !empty;
                else if (local_is(reader, "f")) record->has_formula = 1;
            } else if (kind == XML_READER_TYPE_END_ELEMENT) {
                if (local_is(reader, "v")) in_value = 0;
                else if (local_is(reader, "t")) in_text = 0;
                else if (local_is(reader, "rPh")) phonetic = 0;
            } else if (is_text(kind)) {
                const xmlChar *value = xmlTextReaderConstValue(reader->xml);
                size_t length = value ? (size_t)xmlStrlen(value) : 0;
                if (in_value && !shared && append_text(reader, &reader->raw, (const char *)value, length)) return -1;
                if (in_text && append_text(reader, &reader->inline_text, (const char *)value, length)) return -1;
                if (reader->raw.length + reader->inline_text.length > VALUE_LIMIT)
                    return fail(reader, "native XLSX cell exceeds decode budget");
            }
        }
    }
    record->raw = text(&reader->raw); record->raw_length = (int)reader->raw.length;
    record->inline_text = text(&reader->inline_text); record->inline_length = (int)reader->inline_text.length;
    record->reference = text(&reader->reference); record->cell_type = text(&reader->cell_type); record->style = text(&reader->style);
    record->has_style = reader->has_style;
    record->consumed = xmlTextReaderByteConsumed(reader->xml);
    return 1;
}

opencsv_native_reader *opencsv_native_open(uintptr_t input, int shared_strings) {
    pthread_once(&library_once, initialize_library);
    opencsv_native_reader *reader = calloc(1, sizeof(*reader));
    if (!reader) return NULL;
    reader->input = input; reader->shared_strings = shared_strings;
    reader->xml = xmlReaderForIO(read_input, NULL, reader, NULL, NULL, XML_PARSE_NONET);
    if (!reader->xml) { free(reader); return NULL; }
    xmlTextReaderSetErrorHandler(reader->xml, parser_error, reader);
    if (xmlTextReaderSetParserProp(reader->xml, XML_PARSER_LOADDTD, 0) ||
        xmlTextReaderSetParserProp(reader->xml, XML_PARSER_SUBST_ENTITIES, 0) ||
        xmlTextReaderSetParserProp(reader->xml, XML_PARSER_VALIDATE, 0)) {
        opencsv_native_close(reader); return NULL;
    }
    return reader;
}
int opencsv_native_next(opencsv_native_reader *reader, opencsv_native_record *record) {
    memset(record, 0, sizeof(*record));
    if (reader->failed) return -1;
    for (;;) {
        int next = next_node(reader);
        if (next != 1) return next;
        int kind = xmlTextReaderNodeType(reader->xml);
        if (reader->shared_strings) {
            if (kind == XML_READER_TYPE_ELEMENT && local_is(reader, "si")) {
                record->kind = 4;
                return read_value(reader, record, 1);
            }
        } else if (kind == XML_READER_TYPE_ELEMENT && local_is(reader, "row")) {
            record->kind = 1; record->empty = xmlTextReaderIsEmptyElement(reader->xml);
            if (read_attributes(reader, 0)) return -1;
            record->reference = text(&reader->reference); record->consumed = xmlTextReaderByteConsumed(reader->xml);
            return 1;
        } else if (kind == XML_READER_TYPE_END_ELEMENT && local_is(reader, "row")) {
            record->kind = 3; record->consumed = xmlTextReaderByteConsumed(reader->xml);
            return 1;
        } else if (kind == XML_READER_TYPE_ELEMENT && local_is(reader, "c")) {
            record->kind = 2;
            return read_value(reader, record, 0);
        }
    }
}
const char *opencsv_native_error(opencsv_native_reader *reader) { return reader->error; }
const char *opencsv_native_version(void) { return xmlParserVersion; }
unsigned long opencsv_native_buffer_bytes(opencsv_native_reader *reader) {
    return reader->reference.capacity + reader->cell_type.capacity + reader->style.capacity +
           reader->raw.capacity + reader->inline_text.capacity;
}
void opencsv_native_close(opencsv_native_reader *reader) {
    if (!reader) return;
    xmlFreeTextReader(reader->xml);
    free(reader->reference.data); free(reader->cell_type.data); free(reader->style.data);
    free(reader->raw.data); free(reader->inline_text.data); free(reader);
}
