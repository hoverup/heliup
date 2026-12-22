/* SPDX-License-Identifier: GPL-3.0-only */
/*
 * A model of an STM32F051 ESC's flash, running AM32's OWN flash routine.
 *
 * `Mcu/f051/Src/eeprom.c` from am32-firmware/AM32-bootloader is compiled in
 * unmodified (see shim_eeprom.h). This file supplies only what the part would:
 * 64 KB of flash mapped where the MCU maps it, and a FLASH peripheral.
 *
 * The peripheral is SYNCHRONOUS with the CPU, which is the whole difficulty.
 * A polling model was tried first and observed zero erases: the window in
 * which FLASH_CR_STRT is set lasts a few nanoseconds. So the register page is
 * mapped read-only, every write traps, and the controller runs on the trap —
 * giving the erase the same "already done by the time BSY is read" behaviour
 * the silicon has. No instruction decoding: SIGSEGV unprotects and sets the
 * trap flag, one instruction executes, SIGTRAP re-protects and steps the
 * controller.
 *
 * Erases are not asserted, they are OBSERVED: flash is pre-filled with a
 * marker, so a byte reading 0xFF that was never written was erased by the code
 * under test.
 *
 * Programming is AND-only, as NOR flash is: a program cycle can clear bits but
 * never set them, which is why an erase exists at all. Modelling it as a plain
 * store made one thing untestable — whether reissuing a write is safe. heliup
 * retries every 4-way command, so after a lost ACK `save_flash_nolib` runs a
 * second time over cells it has already programmed, and "the same bytes go in,
 * so nothing changes" is a claim about the silicon, not about the code. Here it
 * is enforced: the flash region traps writes the same way the register page
 * does, and the trap applies `new &= old`.
 */
#define _GNU_SOURCE
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <ucontext.h>
#include <unistd.h>

#include "shim_eeprom.h"

#define MCU_FLASH_START 0x08000000u
#define FLASH_BYTES (64u * 1024u)
#define PAGE 0x400u
/* AM32 bootloader: APPLICATION_ADDRESS = MCU_FLASH_START + FIRMWARE_RELATIVE_START */
#define APPLICATION_ADDRESS (MCU_FLASH_START + 0x1000u)

static FLASH_TypeDef *regs;
static uint8_t *cells;
static uint8_t marker[FLASH_BYTES];
static unsigned long erase_count, reg_writes;
/* Fault injection, so the harness can be shown to go red. HELIUP_MODEL_FAULT:
   "drop=N" ignores the Nth write, "flip=N" corrupts one byte of it. */
static long fault_drop = -1, fault_flip = -1;
static unsigned long write_seq;

/* The real code says FLASH->CR; point that at the trapping page. */
#define FLASH regs

/* The bootloader's own guard, verbatim from bootloader/main.c. */
static bool checkAddressWritable(uint32_t address) { return address >= APPLICATION_ADDRESS; }

#include "eeprom_real.c" /* AM32's file, unmodified but for its include line */

/* Flash cells are write-protected too, so a program cycle can be intercepted
   and given NOR semantics. Off until the initial fill and the marker are in. */
static int flash_armed;
static void flash_prot(int prot) {
  if (flash_armed) mprotect((void *)(uintptr_t)MCU_FLASH_START, FLASH_BYTES, prot);
}

static void controller_step(void) {
  reg_writes++;
  uint32_t cr = regs->CR;
  if ((cr & FLASH_CR_PER) && (cr & FLASH_CR_STRT)) {
    uint32_t page = regs->AR & ~(PAGE - 1u);
    if (page >= MCU_FLASH_START && page + PAGE <= MCU_FLASH_START + FLASH_BYTES) {
      flash_prot(PROT_READ | PROT_WRITE); /* the controller erases, not the CPU */
      memset(cells + (page - MCU_FLASH_START), 0xff, PAGE);
      flash_prot(PROT_READ);
    }
    erase_count++;
    regs->CR &= ~FLASH_CR_STRT;
    regs->SR |= FLASH_SR_EOP;
    regs->SR &= ~FLASH_SR_BSY;
  }
}

/* The half-word a trapped program cycle is landing on, and what was there. */
static volatile uint16_t *prog_at;
static uint16_t prog_was;

static void on_segv(int sig, siginfo_t *info, void *ctx) {
  (void)sig;
  uintptr_t at = (uintptr_t)info->si_addr;
  if (at >= MCU_FLASH_START && at < MCU_FLASH_START + FLASH_BYTES) {
    /* AM32 programs 16 bits at a time and save_flash_nolib rejects odd
       addresses, so the width is known without decoding the instruction. */
    prog_at = (volatile uint16_t *)(at & ~(uintptr_t)1);
    prog_was = *prog_at;
    flash_prot(PROT_READ | PROT_WRITE);
  } else {
    mprotect(regs, sysconf(_SC_PAGESIZE), PROT_READ | PROT_WRITE);
  }
  ((ucontext_t *)ctx)->uc_mcontext.gregs[REG_EFL] |= 0x100; /* TF */
}

static void on_trap(int sig, siginfo_t *info, void *ctx) {
  (void)sig; (void)info;
  ((ucontext_t *)ctx)->uc_mcontext.gregs[REG_EFL] &= ~0x100L;
  if (prog_at != NULL) {
    /* The store has landed. NOR flash cannot set a bit that is already clear;
       only an erase does that. So what the cell actually holds is the AND. */
    *prog_at &= prog_was;
    prog_at = NULL;
    flash_prot(PROT_READ);
    return;
  }
  controller_step();
  mprotect(regs, sysconf(_SC_PAGESIZE), PROT_READ);
}

static void map_all(void) {
  void *p = mmap((void *)(uintptr_t)MCU_FLASH_START, FLASH_BYTES, PROT_READ | PROT_WRITE,
                 MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
  if (p != (void *)(uintptr_t)MCU_FLASH_START) { perror("flash"); exit(2); }
  cells = p;
  for (uint32_t i = 0; i < FLASH_BYTES; i++) cells[i] = (uint8_t)(0xA5 ^ (i & 0xff));
  memcpy(marker, cells, FLASH_BYTES);

  long ps = sysconf(_SC_PAGESIZE);
  regs = mmap(NULL, ps, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (regs == MAP_FAILED) { perror("regs"); exit(2); }
  memset(regs, 0, sizeof(*regs));
  regs->CR = FLASH_CR_LOCK; /* a real part comes up locked */

  struct sigaction segv, trap;
  memset(&segv, 0, sizeof segv);
  memset(&trap, 0, sizeof trap);
  segv.sa_sigaction = on_segv; segv.sa_flags = SA_SIGINFO; sigaction(SIGSEGV, &segv, NULL);
  trap.sa_sigaction = on_trap; trap.sa_flags = SA_SIGINFO; sigaction(SIGTRAP, &trap, NULL);
  mprotect(regs, ps, PROT_READ);
}

/*
 * Server mode: a two-way device on stdin/stdout, so heliup's OWN read and
 * write calls reach AM32's own routines.
 *
 * Request : op byte 'W'|'R'|'Q', u32 address, u32 length, [length bytes if W]
 * Response: status byte 0 ok / 1 write-failed / 2 address-rejected,
 *           u32 length, [length bytes if R]
 *
 * Reads go through AM32's read_flash_bin, writes through save_flash_nolib.
 * Neither is reimplemented here.
 */
static int serve(void) {
  static uint8_t buf[4096];
  for (;;) {
    uint8_t op;
    if (fread(&op, 1, 1, stdin) != 1) return 0;
    if (op == 'Q') return 0;
    uint32_t head[2];
    if (fread(head, sizeof head, 1, stdin) != 1) return 1;
    uint32_t addr = head[0], len = head[1];
    if (len > sizeof buf) return 1;

    uint8_t status = 0;
    uint32_t out_len = 0;
    if (op == 'W') {
      if (fread(buf, 1, len, stdin) != len) return 1;
      write_seq++;
      if ((long)write_seq == fault_drop) { /* silently lose it, like a bad link */ }
      else if (!checkAddressWritable(addr)) status = 2;
      else {
        if ((long)write_seq == fault_flip && len) buf[len / 2] ^= 0xff;
        if (!save_flash_nolib(buf, len, addr)) status = 1;
      }
    } else if (op == 'R') {
      read_flash_bin(buf, addr, (int)len); /* AM32's own reader */
      out_len = len;
    } else if (op == 'E') {
      /* CMD_ERASE_FLASH: the ARM bootloader checks and ACKs, nothing more. */
      if (!checkAddressWritable(addr)) status = 2;
    } else {
      return 1;
    }
    fwrite(&status, 1, 1, stdout);
    fwrite(&out_len, sizeof out_len, 1, stdout);
    if (out_len) fwrite(buf, 1, out_len, stdout);
    fflush(stdout);
  }
}

int main(int argc, char **argv) {
  if (argc >= 2 && strcmp(argv[1], "--serve") == 0) {
    const char *f = getenv("HELIUP_MODEL_FAULT");
    if (f) {
      if (!strncmp(f, "drop=", 5)) fault_drop = atol(f + 5);
      else if (!strncmp(f, "flip=", 5)) fault_flip = atol(f + 5);
    }
    map_all();
    /* Seed with something an ESC would plausibly hold, so a read of the
       application region does not look blank. */
    for (uint32_t i = 0x1000; i < 0x7c00; i++) cells[i] = (uint8_t)((i * 7) & 0xff);
    for (uint32_t i = 0; i < 0xb8; i++) cells[0x7c00 + i] = (uint8_t)((i * 3 + 7) & 0xff);
    memcpy(marker, cells, FLASH_BYTES);
    flash_armed = 1;
    flash_prot(PROT_READ);
    return serve();
  }
  if (argc < 3) { fprintf(stderr, "usage: %s <ops.bin> <out.bin> | --serve\n", argv[0]); return 2; }
  map_all();
  flash_armed = 1;
  flash_prot(PROT_READ);

  FILE *in = fopen(argv[1], "rb");
  if (!in) { perror("ops"); return 2; }

  unsigned long ops = 0, rejected = 0, failed = 0;
  uint32_t header[2];
  static uint8_t buf[4096];
  while (fread(header, sizeof header, 1, in) == 1) {
    uint32_t addr = header[0], len = header[1];
    if (len > sizeof buf) { fprintf(stderr, "op too long\n"); return 2; }
    if (fread(buf, 1, len, in) != len) { fprintf(stderr, "short op\n"); return 2; }
    ops++;
    if (!checkAddressWritable(addr)) { rejected++; continue; }
    if (len == 0) continue; /* an erase command: a no-op on ARM parts */
    if (!save_flash_nolib(buf, len, addr)) failed++;
  }
  fclose(in);

  unsigned long changed = 0, still_ff = 0;
  uint32_t lo = 0xffffffff, hi = 0;
  for (uint32_t i = 0; i < FLASH_BYTES; i++) {
    if (cells[i] == marker[i]) continue;
    changed++;
    if (cells[i] == 0xff) still_ff++;
    uint32_t a = MCU_FLASH_START + i;
    if (a < lo) lo = a;
    if (a > hi) hi = a;
  }
  printf("ops=%lu rejected=%lu failed=%lu erases=%lu regwrites=%lu changed=%lu\n", ops, rejected,
         failed, erase_count, reg_writes, changed);
  printf(changed ? "touched=0x%x..0x%x\n" : "touched=none\n", lo, hi);

  FILE *out = fopen(argv[2], "wb");
  if (!out) { perror("out"); return 2; }
  fwrite(cells, 1, FLASH_BYTES, out);
  fclose(out);
  return 0;
}
