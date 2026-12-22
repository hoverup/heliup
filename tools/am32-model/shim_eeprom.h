/* SPDX-License-Identifier: GPL-3.0-only */
/*
 * Stand-in for the AM32 bootloader's own eeprom.h, so that
 * `Mcu/f051/Src/eeprom.c` compiles UNMODIFIED on a host.
 *
 * The real header pulls in CMSIS and the STM32F0 LL drivers. All the flash
 * routine actually needs from those is the FLASH peripheral layout and its
 * bit definitions, transcribed here from ST's RM0091 (STM32F0x1 reference
 * manual, "Embedded Flash memory" register map). Nothing else is stubbed:
 * the function under test is the upstream source, byte for byte.
 */
#pragma once
#include <stdbool.h>
#include <stdint.h>

#define __IO volatile

typedef struct {
  __IO uint32_t ACR;
  __IO uint32_t KEYR;
  __IO uint32_t OPTKEYR;
  __IO uint32_t SR;
  __IO uint32_t CR;
  __IO uint32_t AR;
  __IO uint32_t RESERVED;
  __IO uint32_t OBR;
  __IO uint32_t WRPR;
} FLASH_TypeDef;

/* RM0091 FLASH_SR */
#define FLASH_SR_BSY (0x1U << 0)
#define FLASH_SR_EOP (0x1U << 5)
/* RM0091 FLASH_CR */
#define FLASH_CR_PG (0x1U << 0)
#define FLASH_CR_PER (0x1U << 1)
#define FLASH_CR_STRT (0x1U << 6)
#define FLASH_CR_LOCK (0x1U << 7)

#define SET_BIT(REG, BIT) ((REG) |= (BIT))


bool save_flash_nolib(const uint8_t *data, uint32_t length, uint32_t add);
void read_flash_bin(uint8_t *data, uint32_t add, int out_buff_len);
