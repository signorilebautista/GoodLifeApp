import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Turnero } from './turnero.entity';
import { TurneroProfesor } from './turnero-profesor.entity';
import { TurnoSocio } from './turno-socio.entity';
import { Profesor } from './profesor.entity';
import { Sede } from './sede.entity';
import { CreateTurnoDto, UpdateProfesorDto, UpdateTurnoDto } from './turno.dto';
import { MailService } from '../mail/mail.service';
import { AuthService, UsuarioRole } from '../auth/auth.service';

/** El gimnasio opera en hora Argentina; los horarios se guardan como hora local, no UTC. */
const GYM_TIMEZONE = 'America/Argentina/Buenos_Aires';
const GYM_UTC_OFFSET = '-03:00';

/** Franja horaria del gimnasio: turnos en punto de 8 a 22hs (coincide con SCHEDULE_HOURS del panel admin). */
const HORA_APERTURA = 8;
const HORA_CIERRE = 22;
const DEFAULT_CUPO = '15';
const hourStr = (h: number) => `${String(h).padStart(2, '0')}:00:00`;

function nowEnGym(): { fecha: string; hora: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: GYM_TIMEZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return {
    fecha: `${get('year')}-${get('month')}-${get('day')}`,
    hora: `${get('hour')}:${get('minute')}:${get('second')}`,
  };
}

export interface TurnoConDetalle {
  dia: string;
  horario: string;
  horaFin: string | null;
  idSede: number;
  sede: string | null;
  estado: boolean | null;
  cantReservas: string | null;
  reservas: string;
  profesorDni: string | null;
  profesorNombre: string | null;
  profesorApellido: string | null;
}

@Injectable()
export class TurneroService implements OnModuleInit {
  private readonly logger = new Logger(TurneroService.name);

  constructor(
    @InjectRepository(Turnero)
    private readonly turneroRepository: Repository<Turnero>,
    @InjectRepository(TurneroProfesor)
    private readonly turneroProfesorRepository: Repository<TurneroProfesor>,
    @InjectRepository(TurnoSocio)
    private readonly turnoSocioRepository: Repository<TurnoSocio>,
    @InjectRepository(Profesor)
    private readonly profesorRepository: Repository<Profesor>,
    @InjectRepository(Sede)
    private readonly sedeRepository: Repository<Sede>,
    private readonly mailService: MailService,
    private readonly authService: AuthService,
  ) {}

  /** Corre la limpieza también al arrancar el server, sin esperar a la próxima hora en punto. */
  async onModuleInit(): Promise<void> {
    await this.removeExpired();
  }

  findAll(filters: { desde?: string; hasta?: string; profesor?: string }): Promise<TurnoConDetalle[]> {
    const qb = this.turneroRepository
      .createQueryBuilder('t')
      .leftJoin(
        TurneroProfesor,
        'tp',
        'tp.dia = t.dia AND tp.horario = t.horario AND tp."idSede" = t."idSede"',
      )
      .leftJoin(Profesor, 'p', 'p."DNI" = tp."DNIProfe"')
      .leftJoin(Sede, 's', 's."idSede" = t."idSede"')
      .leftJoin(TurnoSocio, 'ts', 'ts."idSede" = t."idSede" AND ts.dia = t.dia AND ts.horario = t.horario')
      .select('t.dia', 'dia')
      .addSelect('t.horario', 'horario')
      .addSelect('t."horaFin"', 'horaFin')
      .addSelect('t."idSede"', 'idSede')
      .addSelect('s."nombreSede"', 'sede')
      .addSelect('t.estado', 'estado')
      .addSelect('t."cantReservas"', 'cantReservas')
      .addSelect('COUNT(DISTINCT ts."DNISocio")', 'reservas')
      .addSelect('p."DNI"', 'profesorDni')
      .addSelect('p.nombre', 'profesorNombre')
      .addSelect('p.apellido', 'profesorApellido')
      .groupBy('t.dia')
      .addGroupBy('t.horario')
      .addGroupBy('t."horaFin"')
      .addGroupBy('t."idSede"')
      .addGroupBy('s."nombreSede"')
      .addGroupBy('t.estado')
      .addGroupBy('t."cantReservas"')
      .addGroupBy('p."DNI"')
      .addGroupBy('p.nombre')
      .addGroupBy('p.apellido');

    if (filters.desde) {
      qb.andWhere('t.dia >= :desde', { desde: filters.desde });
    }
    if (filters.hasta) {
      qb.andWhere('t.dia <= :hasta', { hasta: filters.hasta });
    }
    if (filters.profesor) {
      qb.andWhere('(p.nombre ILIKE :profesor OR p.apellido ILIKE :profesor)', {
        profesor: `%${filters.profesor}%`,
      });
    }

    qb.orderBy('t.dia', 'ASC').addOrderBy('t.horario', 'ASC');
    return qb.getRawMany();
  }

  /** Profesores activos, con el rol de su cuenta (null si no tiene cuenta para ingresar). */
  async findProfesores(): Promise<(Profesor & { rol: UsuarioRole | null })[]> {
    const profesores = await this.profesorRepository.find({ where: { estado: 'A' }, order: { apellido: 'ASC' } });
    const roles = await this.authService.getRolesByMails(profesores.map(p => p.mail).filter((m): m is string => !!m));
    return profesores.map(p => ({ ...p, rol: (p.mail && roles.get(p.mail)) || null }));
  }

  findSedes(): Promise<Sede[]> {
    return this.sedeRepository.find({ order: { idSede: 'ASC' } });
  }

  async createSede(dto: { nombre: string; direccion?: string }): Promise<Sede> {
    await this.sedeRepository.query(
      `SELECT setval(pg_get_serial_sequence('"Sedes"', 'idSede'), COALESCE((SELECT MAX("idSede") FROM "Sedes"), 0))`,
    );
    const result = await this.sedeRepository.query(
      `INSERT INTO "Sedes" ("nombreSede", "direccion") VALUES ($1, $2) RETURNING *`,
      [dto.nombre, dto.direccion ?? null],
    );
    return result[0];
  }

  async deleteSede(id: number): Promise<void> {
    await this.sedeRepository.delete({ idSede: id });
  }

  async createProfesor(dto: { dni: string; nombre: string; apellido: string; telefono?: string; mail?: string; idSede?: string; rol?: UsuarioRole }): Promise<Profesor> {
    // Si ya existe con estado 'B', reactivar en lugar de insertar duplicado
    const existing = await this.profesorRepository.findOne({ where: { dni: dto.dni } });
    if (existing) {
      await this.profesorRepository.update({ dni: dto.dni }, {
        nombre: dto.nombre,
        apellido: dto.apellido,
        telefono: dto.telefono ?? existing.telefono,
        mail: dto.mail ?? existing.mail,
        idSede: dto.idSede ?? existing.idSede,
        estado: 'A',
      });
      const reactivado = await this.profesorRepository.findOne({ where: { dni: dto.dni } });
      if (dto.mail) {
        try {
          const tempPassword = this.authService.generateTempPassword();
          await this.authService.createUsuario(dto.mail, `${dto.nombre} ${dto.apellido}`, dto.dni, tempPassword, dto.rol);
          await this.mailService.sendWelcome(dto.mail, dto.nombre, tempPassword);
        } catch (err) {
          this.logger.error(`No se pudo crear usuario/enviar mail al profesor ${dto.dni}: ${err?.message ?? err}`);
        }
      }
      return reactivado;
    }

    const profesor = this.profesorRepository.create({
      dni: dto.dni,
      nombre: dto.nombre,
      apellido: dto.apellido,
      telefono: dto.telefono ?? null,
      mail: dto.mail ?? null,
      idSede: dto.idSede ?? null,
      estado: 'A',
    });
    const saved = await this.profesorRepository.save(profesor);

    if (dto.mail) {
      try {
        const tempPassword = this.authService.generateTempPassword();
        await this.authService.createUsuario(dto.mail, `${dto.nombre} ${dto.apellido}`, dto.dni, tempPassword, dto.rol);
        await this.mailService.sendWelcome(dto.mail, dto.nombre, tempPassword);
      } catch (err) {
        this.logger.error(`No se pudo crear usuario/enviar mail al profesor ${dto.dni}: ${err?.message ?? err}`);
      }
    }

    return saved;
  }

  async deleteProfesor(dni: string): Promise<void> {
    const prof = await this.profesorRepository.findOne({ where: { dni } });
    if (!prof) throw new NotFoundException(`Profesor con DNI ${dni} no encontrado`);

    // Sacar al profesor de los turnos futuros pero conservar su registro
    await this.turneroProfesorRepository.delete({ dniProfe: dni });
    await this.profesorRepository.update({ dni }, { estado: 'B' });

    // Eliminar usuario para que no pueda seguir ingresando al sistema
    if (prof.mail) {
      await this.authService.deleteByMail(prof.mail).catch(() => {});
    }
  }

  async reenviarMailProfesor(dni: string): Promise<{ ok: boolean }> {
    const prof = await this.profesorRepository.findOne({ where: { dni } });
    if (!prof) throw new NotFoundException(`Profesor con DNI ${dni} no encontrado`);
    if (!prof.mail) throw new Error('El profesor no tiene email registrado');
    const tempPassword = this.authService.generateTempPassword();
    await this.authService.createUsuario(prof.mail, prof.nombre, dni, tempPassword);
    await this.mailService.sendWelcome(prof.mail, prof.nombre, tempPassword);
    return { ok: true };
  }

  async updateSede(id: number, body: { nombreSede?: string; direccion?: string }): Promise<Sede> {
    const sede = await this.sedeRepository.findOne({ where: { idSede: id } });
    if (!sede) throw new NotFoundException(`Sede ${id} no encontrada`);
    if (body.nombreSede !== undefined) sede.nombreSede = body.nombreSede;
    if (body.direccion !== undefined) sede.direccion = body.direccion;
    return this.sedeRepository.save(sede);
  }

  async updateProfesor(dni: string, body: UpdateProfesorDto): Promise<Profesor & { rol: UsuarioRole | null }> {
    const prof = await this.profesorRepository.findOne({ where: { dni } });
    if (!prof) throw new NotFoundException(`Profesor con DNI ${dni} no encontrado`);

    // El rol vive en la cuenta (tabla Usuarios), que se identifica por el mail actual del profesor.
    if (body.rol !== undefined) {
      const cambiado = prof.mail ? await this.authService.setRoleByMail(prof.mail, body.rol) : false;
      if (!cambiado) {
        throw new BadRequestException('Este profesor no tiene una cuenta para ingresar (falta el mail), así que no se le puede asignar un rol.');
      }
    }

    if (body.nombre !== undefined) prof.nombre = body.nombre;
    if (body.apellido !== undefined) prof.apellido = body.apellido;
    if (body.telefono !== undefined) prof.telefono = body.telefono;
    if (body.mail !== undefined) prof.mail = body.mail;
    if (body.idSede !== undefined) prof.idSede = body.idSede;
    const saved = await this.profesorRepository.save(prof);
    const roles = saved.mail ? await this.authService.getRolesByMails([saved.mail]) : new Map<string, UsuarioRole>();
    return { ...saved, rol: (saved.mail && roles.get(saved.mail)) || null };
  }

  async create(dto: CreateTurnoDto): Promise<void> {
    try {
      await this.turneroRepository.manager.transaction(async (manager) => {
        await manager.save(
          manager.create(Turnero, {
            dia: dto.dia,
            horario: dto.horario,
            horaFin: dto.horaFin ?? null,
            idSede: dto.idSede,
            cantReservas: dto.cantReservas ?? '0',
            estado: dto.estado ?? true,
          }),
        );
        if (dto.dniProfesor) {
          await manager.save(
            manager.create(TurneroProfesor, {
              dniProfe: dto.dniProfesor,
              dia: dto.dia,
              horario: dto.horario,
              idSede: dto.idSede,
            }),
          );
        }
      });
    } catch (err) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException('Ya existe un turno para esa fecha, horario y sede');
      }
      throw err;
    }
  }

  private isUniqueViolation(err: unknown): boolean {
    return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
  }

  async update(dto: UpdateTurnoDto): Promise<void> {
    try {
      await this.runUpdate(dto);
    } catch (err) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException('Ya existe un turno para esa fecha, horario y sede');
      }
      throw err;
    }
  }

  private async runUpdate(dto: UpdateTurnoDto): Promise<void> {
    await this.turneroRepository.manager.transaction(async (manager) => {
      const existing = await manager.findOne(Turnero, {
        where: { dia: dto.oldDia, horario: dto.oldHorario, idSede: dto.oldIdSede },
      });
      if (!existing) {
        throw new NotFoundException('Turno no encontrado');
      }

      const keyChanged =
        dto.oldDia !== dto.dia || dto.oldHorario !== dto.horario || dto.oldIdSede !== dto.idSede;

      if (keyChanged) {
        await manager.query(
          'UPDATE "Turno-Socio" SET dia = $1, horario = $2, "idSede" = $3 WHERE dia = $4 AND horario = $5 AND "idSede" = $6',
          [dto.dia, dto.horario, dto.idSede, dto.oldDia, dto.oldHorario, dto.oldIdSede],
        );
        await manager.delete(TurneroProfesor, {
          dia: dto.oldDia,
          horario: dto.oldHorario,
          idSede: dto.oldIdSede,
        });
        await manager.delete(Turnero, { dia: dto.oldDia, horario: dto.oldHorario, idSede: dto.oldIdSede });
        await manager.save(
          manager.create(Turnero, {
            dia: dto.dia,
            horario: dto.horario,
            horaFin: dto.horaFin ?? null,
            idSede: dto.idSede,
            cantReservas: dto.cantReservas ?? existing.cantReservas,
            estado: dto.estado ?? existing.estado,
          }),
        );
        if (dto.dniProfesor) {
          await manager.save(
            manager.create(TurneroProfesor, {
              dniProfe: dto.dniProfesor,
              dia: dto.dia,
              horario: dto.horario,
              idSede: dto.idSede,
            }),
          );
        }
      } else {
        await manager.update(
          Turnero,
          { dia: dto.dia, horario: dto.horario, idSede: dto.idSede },
          {
            horaFin: dto.horaFin ?? null,
            cantReservas: dto.cantReservas ?? existing.cantReservas,
            estado: dto.estado ?? existing.estado,
          },
        );
        await manager.delete(TurneroProfesor, { dia: dto.dia, horario: dto.horario, idSede: dto.idSede });
        if (dto.dniProfesor) {
          await manager.save(
            manager.create(TurneroProfesor, {
              dniProfe: dto.dniProfesor,
              dia: dto.dia,
              horario: dto.horario,
              idSede: dto.idSede,
            }),
          );
        }
      }
    });
  }

  async remove(dia: string, horario: string, idSede: number): Promise<void> {
    await this.turneroRepository.manager.transaction(async (manager) => {
      await manager.delete(TurnoSocio, { dia, horario, idSede });
      await manager.delete(TurneroProfesor, { dia, horario, idSede });
      const result = await manager.delete(Turnero, { dia, horario, idSede });
      if (!result.affected) {
        throw new NotFoundException('Turno no encontrado');
      }
    });
  }

  /**
   * Borra los turnos cuya fecha+hora de fin (o, si no tiene, hora de inicio)
   * ya pasó hace más de 24hs. Corre cada hora; el criterio se evalúa en SQL
   * para no depender de la zona horaria del proceso Node.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async removeExpired(): Promise<void> {
    await this.turneroRepository.manager.transaction(async (manager) => {
      const expired: { dia: string; horario: string; idSede: number }[] = await manager.query(
        `SELECT dia, horario, "idSede" AS "idSede" FROM "Turnero"
         WHERE (dia + COALESCE("horaFin", horario)) < (NOW() - INTERVAL '24 hours')`,
      );
      if (expired.length === 0) return;

      for (const t of expired) {
        await manager.delete(TurnoSocio, { dia: t.dia, horario: t.horario, idSede: t.idSede });
        await manager.delete(TurneroProfesor, { dia: t.dia, horario: t.horario, idSede: t.idSede });
        await manager.delete(Turnero, { dia: t.dia, horario: t.horario, idSede: t.idSede });
      }
      this.logger.log(`Turnos vencidos eliminados: ${expired.length}`);
    });
  }

  async findDisponibles(idSede: number, dia: string): Promise<{ horario: string; horaFin: string | null; cantReservas: string | null; reservas: string; profesorNombre: string | null; profesorApellido: string | null }[]> {
    const existentes = await this.turneroRepository
      .createQueryBuilder('t')
      .leftJoin(TurnoSocio, 'ts', 'ts."idSede" = t."idSede" AND ts.dia = t.dia AND ts.horario = t.horario')
      .leftJoin(
        TurneroProfesor,
        'tp',
        'tp.dia = t.dia AND tp.horario = t.horario AND tp."idSede" = t."idSede"',
      )
      .leftJoin(Profesor, 'p', 'p."DNI" = tp."DNIProfe"')
      .select('t.horario', 'horario')
      .addSelect('t."horaFin"', 'horaFin')
      .addSelect('t."cantReservas"', 'cantReservas')
      .addSelect('COUNT(DISTINCT ts."DNISocio")', 'reservas')
      .addSelect('p.nombre', 'profesorNombre')
      .addSelect('p.apellido', 'profesorApellido')
      .where('t."idSede" = :idSede', { idSede })
      .andWhere('t.dia = :dia', { dia })
      .andWhere('t.estado = true')
      .groupBy('t.horario')
      .addGroupBy('t."horaFin"')
      .addGroupBy('t."cantReservas"')
      .addGroupBy('p.nombre')
      .addGroupBy('p.apellido')
      .getRawMany();

    const porHorario = new Map(existentes.map((t) => [t.horario.slice(0, 5), t]));

    const { fecha, hora } = nowEnGym();
    const turnos: typeof existentes = [];
    for (let h = HORA_APERTURA; h < HORA_CIERRE; h++) {
      const horario = hourStr(h);
      // Si es el día de hoy, no mostrar horas ya pasadas.
      if (dia === fecha && horario < hora) continue;

      const existente = porHorario.get(horario.slice(0, 5));
      if (existente) {
        turnos.push(existente);
      } else {
        turnos.push({
          horario,
          horaFin: hourStr(h + 1),
          cantReservas: DEFAULT_CUPO,
          reservas: '0',
          profesorNombre: null,
          profesorApellido: null,
        });
      }
    }

    return turnos.sort((a, b) => a.horario.localeCompare(b.horario));
  }

  async findReservasBySocio(dni: string): Promise<{ dia: string; horario: string; idSede: number; nombreSede: string; profesorNombre: string | null; profesorApellido: string | null }[]> {
    return this.turnoSocioRepository
      .createQueryBuilder('ts')
      .innerJoin(Sede, 's', 's."idSede" = ts."idSede"')
      .leftJoin(
        TurneroProfesor,
        'tp',
        'tp.dia = ts.dia AND tp.horario = ts.horario AND tp."idSede" = ts."idSede"',
      )
      .leftJoin(Profesor, 'p', 'p."DNI" = tp."DNIProfe"')
      .select('ts.dia', 'dia')
      .addSelect('ts.horario', 'horario')
      .addSelect('ts."idSede"', 'idSede')
      .addSelect('s."nombreSede"', 'nombreSede')
      .addSelect('p.nombre', 'profesorNombre')
      .addSelect('p.apellido', 'profesorApellido')
      .where('ts."DNISocio" = :dni', { dni })
      .andWhere('(ts.dia > :fecha OR (ts.dia = :fecha AND ts.horario >= :hora))', nowEnGym())
      .orderBy('ts.dia', 'ASC')
      .addOrderBy('ts.horario', 'ASC')
      .getRawMany();
  }

  async crearReserva(dni: string, idSede: number, dia: string, horario: string): Promise<void> {
    const turno = await this.turneroRepository.findOne({ where: { idSede, dia, horario } });
    if (!turno) {
      const hora = Number(horario.slice(0, 2));
      await this.turneroRepository.save(
        this.turneroRepository.create({
          idSede,
          dia,
          horario,
          horaFin: hourStr(hora + 1),
          cantReservas: DEFAULT_CUPO,
          estado: true,
        }),
      );
    }

    await this.turnoSocioRepository.save(
      this.turnoSocioRepository.create({ dniSocio: dni, idSede, dia, horario }),
    );
  }

  /** Cancela una reserva de socio. No se permite cancelar a menos de 30 minutos del inicio del turno. */
  async cancelarReserva(dni: string, idSede: number, dia: string, horario: string): Promise<void> {
    const reserva = await this.turnoSocioRepository.findOne({ where: { dniSocio: dni, idSede, dia, horario } });
    if (!reserva) throw new NotFoundException('Reserva no encontrada');

    const inicioTurno = new Date(`${dia}T${horario}${GYM_UTC_OFFSET}`);
    const minutosParaElTurno = (inicioTurno.getTime() - Date.now()) / 60000;
    if (minutosParaElTurno < 30) {
      throw new ConflictException('Solo se puede cancelar con al menos 30 minutos de anticipación');
    }

    await this.turnoSocioRepository.delete({ dniSocio: dni, idSede, dia, horario });
  }

  /** Socios con una reserva cuyo horario ya empezó y todavía no terminó (para el panel de control de acceso). */
  async findEnCurso(): Promise<{
    dni: string;
    nombre: string;
    apellido: string;
    idSede: number;
    nombreSede: string;
    horario: string;
    horaFin: string | null;
  }[]> {
    const { fecha, hora } = nowEnGym();
    return this.turnoSocioRepository.manager.query(
      `SELECT ts."DNISocio" AS dni, s.nombre, s.apellido, ts."idSede" AS "idSede",
              sede."nombreSede" AS "nombreSede", ts.horario, t."horaFin" AS "horaFin"
       FROM "Turno-Socio" ts
       JOIN "Turnero" t ON t.dia = ts.dia AND t.horario = ts.horario AND t."idSede" = ts."idSede"
       JOIN "Socios" s ON s."DNI"::text = ts."DNISocio"::text
       JOIN "Sedes" sede ON sede."idSede" = ts."idSede"
       WHERE ts.dia = $1 AND ts.horario <= $2 AND (t."horaFin" IS NULL OR t."horaFin" > $2)
       ORDER BY ts.horario ASC`,
      [fecha, hora],
    );
  }

  /** Socios que reservaron un turno puntual (para el detalle del turno en el admin). */
  async findAsistentes(dia: string, horario: string, idSede: number): Promise<{ dni: string; nombre: string; apellido: string; telefono: string | null }[]> {
    return this.turnoSocioRepository.manager.query(
      `SELECT s."DNI" AS dni, s.nombre, s.apellido, s.telefono
       FROM "Turno-Socio" ts
       JOIN "Socios" s ON s."DNI"::text = ts."DNISocio"::text
       WHERE ts.dia = $1 AND ts.horario = $2 AND ts."idSede" = $3
       ORDER BY s.apellido ASC, s.nombre ASC`,
      [dia, horario, idSede],
    );
  }
}
