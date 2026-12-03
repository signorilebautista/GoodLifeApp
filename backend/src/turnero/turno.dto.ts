import { IsBoolean, IsIn, IsInt, IsNumberString, IsOptional, IsString } from 'class-validator';
import { USUARIO_ROLES, UsuarioRole } from '../auth/auth.service';

export class CreateSedeDto {
  @IsString() nombre: string;
  @IsOptional() @IsString() direccion?: string;
}

export class CreateProfesorDto {
  @IsNumberString() dni: string;
  @IsString() nombre: string;
  @IsString() apellido: string;
  @IsOptional() @IsString() telefono?: string;
  @IsOptional() @IsString() mail?: string;
  @IsOptional() @IsNumberString() idSede?: string;
  @IsOptional() @IsIn(USUARIO_ROLES) rol?: UsuarioRole;
}

export class UpdateProfesorDto {
  @IsOptional() @IsString() nombre?: string;
  @IsOptional() @IsString() apellido?: string;
  @IsOptional() @IsString() telefono?: string;
  @IsOptional() @IsString() mail?: string;
  @IsOptional() @IsNumberString() idSede?: string;
  @IsOptional() @IsIn(USUARIO_ROLES) rol?: UsuarioRole;
}

export class CreateMembresiaDto {
  @IsString() nombreMembresia: string;
}

export class CreateTurnoDto {
  @IsString()
  dia: string;

  @IsString()
  horario: string;

  @IsOptional()
  @IsString()
  horaFin?: string;

  @IsInt()
  idSede: number;

  @IsOptional()
  @IsNumberString()
  dniProfesor?: string;

  @IsOptional()
  @IsNumberString()
  cantReservas?: string;

  @IsOptional()
  @IsBoolean()
  estado?: boolean;
}

export class CreateReservaDto {
  @IsNumberString() dni: string;
  @IsInt() idSede: number;
  @IsString() dia: string;
  @IsString() horario: string;
}

export class UpdateTurnoDto extends CreateTurnoDto {
  @IsString()
  oldDia: string;

  @IsString()
  oldHorario: string;

  @IsInt()
  oldIdSede: number;
}
