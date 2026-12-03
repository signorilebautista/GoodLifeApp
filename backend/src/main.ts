import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import express from 'express';
import { AppModule } from './app.module';

// Vercel detecta este entrypoint (src/main.ts con bootstrap()+listen()) y lo
// empaqueta como Vercel Function; no usar un handler/adapter manual acá,
// el soporte zero-config de Vercel para NestJS requiere este patrón estándar.
async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });

  // Límite más alto que el default (100kb) para admitir la foto de perfil del
  // socio, que se sube como data URL en base64 dentro del body JSON.
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true, limit: '5mb' }));

  app.enableCors();
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      // Los mensajes de class-validator (ej. "dni must be a number string") son para debug,
      // no para mostrarle al usuario final. Devolvemos algo genérico y entendible en su lugar.
      exceptionFactory: () =>
        new BadRequestException('Revisá los datos ingresados: falta completar algo o hay un formato inválido.'),
    }),
  );

  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
