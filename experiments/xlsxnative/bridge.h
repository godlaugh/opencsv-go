#ifndef OPENCSV_NATIVE_XLSX_BRIDGE_H
#define OPENCSV_NATIVE_XLSX_BRIDGE_H
#include <stdint.h>

typedef struct opencsv_native_reader opencsv_native_reader;
typedef struct {
    int kind, empty, has_value, has_formula, has_style;
    long consumed;
    const char *reference, *cell_type, *style, *raw, *inline_text;
    int raw_length, inline_length;
} opencsv_native_record;

opencsv_native_reader *opencsv_native_open(uintptr_t input, int shared_strings);
int opencsv_native_next(opencsv_native_reader *, opencsv_native_record *);
const char *opencsv_native_error(opencsv_native_reader *);
void opencsv_native_close(opencsv_native_reader *);
const char *opencsv_native_version(void);
unsigned long opencsv_native_buffer_bytes(opencsv_native_reader *);
int opencsv_native_read(uintptr_t input, char *buffer, int length);
#endif
