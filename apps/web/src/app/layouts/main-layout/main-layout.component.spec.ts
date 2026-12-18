import { appTestProviders } from "@/app/testing/app-test-providers";
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { MainLayoutComponent } from './main-layout.component';

describe('MainLayoutComponent', () => {
  let component: MainLayoutComponent;
  let fixture: ComponentFixture<MainLayoutComponent>;

  beforeEach(async () => {
    // Other specs may leave a partial window.promptops mock behind: run this one without the desktop bridge.
    delete (window as unknown as { promptops?: unknown }).promptops;
    await TestBed.configureTestingModule({
      imports: [MainLayoutComponent],
      providers: appTestProviders,
    })
    .compileComponents();

    fixture = TestBed.createComponent(MainLayoutComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});
