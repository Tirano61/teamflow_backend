import { Transform } from 'class-transformer';
import { IsEmail, IsString, MinLength } from 'class-validator';
import { normalizeEmailInput } from '../helpers/normalize-email';
import { IsAccountPassword } from './account-password.rules';

export class CreateUserDto {
  @Transform(({ value }) => normalizeEmailInput(value))
  @IsString()
  @IsEmail()
  email: string;

  @IsAccountPassword()
  password: string;

  @IsString()
  @MinLength(1)
  fullName: string;
}
