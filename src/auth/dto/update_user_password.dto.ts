import { IsAccountPassword } from './account-password.rules';

export class UpdateUserPasswordDto {
  @IsAccountPassword()
  password: string;
}
