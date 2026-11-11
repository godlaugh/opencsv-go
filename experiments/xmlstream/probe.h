#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <libxml/xmlreader.h>

typedef struct {
    uint64_t hash, starts, ends, attributes, text_bytes, rows, cells;
    int status;
} probe_result;

static void add(probe_result *r, const char *s) {
    if (s) while (*s) { r->hash = (r->hash ^ (unsigned char)*s++) * UINT64_C(1099511628211); }
}
static void zero(probe_result *r) { r->hash *= UINT64_C(1099511628211); }
static void name(probe_result *r, xmlTextReaderPtr reader) {
    add(r, (const char *)xmlTextReaderConstNamespaceUri(reader)); zero(r);
    add(r, (const char *)xmlTextReaderConstLocalName(reader)); zero(r);
}
static xmlParserInputPtr deny_external(const char *url, const char *id, xmlParserCtxtPtr ctxt) { return NULL; }
static void quiet_error(void *arg, const char *msg, xmlParserSeverities severity, xmlTextReaderLocatorPtr locator) {}

static probe_result scan_xml(const char *path) {
    probe_result r = {.hash = UINT64_C(14695981039346656037)};
    /* Standalone experiment only. Never enable DTDs, entity substitution,
       recovery, huge-document mode, network access, or external resources. */
    xmlSetExternalEntityLoader(deny_external);
    xmlTextReaderPtr reader = xmlReaderForFile(path, NULL, XML_PARSE_NONET);
    if (!reader) { r.status = -1; return r; }
    xmlTextReaderSetErrorHandler(reader, quiet_error, NULL);
    int next, in_text = 0;
    while ((next = xmlTextReaderRead(reader)) == 1) {
        int kind = xmlTextReaderNodeType(reader);
        if (kind == XML_READER_TYPE_ELEMENT) {
            in_text = 0; r.starts++; add(&r, "S"); name(&r, reader);
            const char *local = (const char *)xmlTextReaderConstLocalName(reader);
            if (!strcmp(local, "row")) r.rows++;
            if (!strcmp(local, "c")) r.cells++;
            int empty = xmlTextReaderIsEmptyElement(reader);
            if (xmlTextReaderMoveToFirstAttribute(reader) == 1) {
                do {
                    if (xmlTextReaderIsNamespaceDecl(reader)) continue;
                    r.attributes++; add(&r, "A"); name(&r, reader);
                    add(&r, (const char *)xmlTextReaderConstValue(reader)); zero(&r);
                } while (xmlTextReaderMoveToNextAttribute(reader) == 1);
                xmlTextReaderMoveToElement(reader);
            }
            if (empty) { r.ends++; add(&r, "E"); name(&r, reader); }
        } else if (kind == XML_READER_TYPE_END_ELEMENT) {
            in_text = 0; r.ends++; add(&r, "E"); name(&r, reader);
        } else if (kind == XML_READER_TYPE_TEXT || kind == XML_READER_TYPE_CDATA ||
                   kind == XML_READER_TYPE_WHITESPACE || kind == XML_READER_TYPE_SIGNIFICANT_WHITESPACE) {
            const char *text = (const char *)xmlTextReaderConstValue(reader);
            if (text && *text) {
                if (!in_text) { add(&r, "D"); in_text = 1; }
                r.text_bytes += strlen(text); add(&r, text);
            }
        } else if (kind == XML_READER_TYPE_DOCUMENT_TYPE || kind == XML_READER_TYPE_ENTITY_REFERENCE) {
            r.status = -2; break;
        }
    }
    if (next < 0) r.status = -3;
    xmlFreeTextReader(reader);
    return r;
}
static const char *probe_compiled_version(void) { return LIBXML_DOTTED_VERSION; }
static const char *probe_runtime_version(void) { return xmlParserVersion; }

typedef struct { probe_result result; xmlParserCtxtPtr parser; int in_text; } sax_probe;
static void sax_name(probe_result *r, const xmlChar *uri, const xmlChar *local) {
    add(r, (const char *)uri); zero(r); add(r, (const char *)local); zero(r);
}
static void add_bytes(probe_result *r, const xmlChar *data, int size) {
    for (int i = 0; i < size; i++) r->hash = (r->hash ^ data[i]) * UINT64_C(1099511628211);
}
static void sax_start(void *user, const xmlChar *local, const xmlChar *prefix, const xmlChar *uri,
                      int namespace_count, const xmlChar **namespaces, int count, int defaults, const xmlChar **attrs) {
    sax_probe *s = user; probe_result *r = &s->result;
    s->in_text = 0; r->starts++; add(r, "S"); sax_name(r, uri, local);
    if (!strcmp((const char *)local, "row")) r->rows++;
    if (!strcmp((const char *)local, "c")) r->cells++;
    for (int i = 0; i < count; i++) {
        r->attributes++; add(r, "A"); sax_name(r, attrs[5*i+2], attrs[5*i]);
        add_bytes(r, attrs[5*i+3], (int)(attrs[5*i+4]-attrs[5*i+3])); zero(r);
    }
}
static void sax_end(void *user, const xmlChar *local, const xmlChar *prefix, const xmlChar *uri) {
    sax_probe *s = user; s->in_text = 0; s->result.ends++;
    add(&s->result, "E"); sax_name(&s->result, uri, local);
}
static void sax_text(void *user, const xmlChar *text, int size) {
    sax_probe *s = user;
    if (size > 0) {
        if (!s->in_text) { add(&s->result, "D"); s->in_text = 1; }
        s->result.text_bytes += size; add_bytes(&s->result, text, size);
    }
}
static void sax_doctype(void *user, const xmlChar *name, const xmlChar *public_id, const xmlChar *system_id) {
    sax_probe *s = user; s->result.status = -2; xmlStopParser(s->parser);
}
static void sax_error(void *user, const char *message, ...) { ((sax_probe *)user)->result.status = -3; }
static xmlEntityPtr sax_entity(void *user, const xmlChar *name) { return xmlGetPredefinedEntity(name); }
static probe_result scan_sax(const char *path) {
    sax_probe s = {.result = {.hash = UINT64_C(14695981039346656037)}};
    FILE *file = fopen(path, "rb");
    if (!file) { s.result.status = -1; return s.result; }
    xmlSAXHandler handler = {0};
    handler.initialized = XML_SAX2_MAGIC;
    handler.startElementNs = sax_start; handler.endElementNs = sax_end;
    handler.characters = sax_text; handler.cdataBlock = sax_text;
    handler.internalSubset = sax_doctype; handler.externalSubset = sax_doctype;
    handler.error = sax_error; handler.fatalError = sax_error; handler.getEntity = sax_entity;
    xmlSetExternalEntityLoader(deny_external);
    s.parser = xmlCreatePushParserCtxt(&handler, &s, NULL, 0, NULL);
    if (!s.parser) { fclose(file); s.result.status = -1; return s.result; }
    xmlCtxtUseOptions(s.parser, XML_PARSE_NONET);
    char buffer[65536]; size_t size;
    while ((size = fread(buffer, 1, sizeof(buffer), file)) != 0) {
        if (xmlParseChunk(s.parser, buffer, (int)size, 0) != 0 || s.result.status != 0) { s.result.status = -3; break; }
    }
    if (s.result.status == 0 && (ferror(file) || xmlParseChunk(s.parser, NULL, 0, 1) != 0 || !s.parser->wellFormed)) s.result.status = -3;
    xmlFreeParserCtxt(s.parser); fclose(file);
    return s.result;
}
